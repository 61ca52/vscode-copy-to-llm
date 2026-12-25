"use strict";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Minimatch } from "minimatch";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

let gitPath: string | undefined;

/**
 * Find the Git binary once and return its absolute path.
 * With a bare name, Node on Windows prefers a git.exe in the workspace.
 */
async function findGit(): Promise<string> {
  gitPath ??= await gitFromExtension() ?? await gitFromPath();
  if (!gitPath) {
    throw new Error('Git not found. Install Git or set "git.path".');
  }
  return gitPath;
}

/**
 * Git path of the built-in Git extension, includes the "git.path" setting
 */
async function gitFromExtension(): Promise<string | undefined> {
  try {
    const git = await vscode.extensions.getExtension("vscode.git")?.activate();
    const file = git?.getAPI(1).git.path;
    return file && path.isAbsolute(file) ? file : undefined;
  } catch {
    // Git support disabled: getAPI throws
    return undefined;
  }
}

/**
 * First Git binary in an absolute PATH folder outside the workspace
 */
async function gitFromPath(): Promise<string | undefined> {
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    // Quotes: allowed in Windows PATH
    const folder = entry.replace(/^"(.*)"$/, "$1");
    const file = path.resolve(folder, name);
    if (!path.isAbsolute(folder) || vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))) {
      continue;
    }
    try {
      await fs.promises.access(file, fs.constants.X_OK);
      if ((await fs.promises.stat(file)).isFile()) {
        return file;
      }
    } catch {
      // Missing or not executable
    }
  }
  return undefined;
}

/**
 * Safely execute a git command with proper argument handling (no shell injection).
 * A failure throws an error with the folder and the reason.
 */
async function gitCommand(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(await findGit(), args, { cwd, maxBuffer: Infinity });
    return stdout;
  } catch (err: any) {
    // diff --no-index: 1 with output = differences found
    if (err.code === 1 && err.stdout && args.includes("--no-index")) {
      return err.stdout;
    }
    // Skip warnings: Git prints "LF will be replaced by CRLF" before the error
    const lines: string[] = (err.stderr || err.message).trim().split("\n");
    const reason = lines.find(line => !line.startsWith("warning:")) ?? lines[0];
    err.message = `${cwd}: ${reason}`;
    throw err;
  }
}

/**
 * Staged and unstaged changes against HEAD, before the first commit against the empty tree
 */
async function gitDiff(cwd: string, paths: string[]): Promise<string> {
  let base = "HEAD";
  try {
    await gitCommand(["rev-parse", "--verify", "--quiet", "HEAD"], cwd);
  } catch (err: any) {
    // 1: no commit yet
    if (err.code !== 1) {
      throw err;
    }
    base = (await gitCommand(["hash-object", "-t", "tree", "/dev/null"], cwd)).trim();
  }
  // "--" even without paths: folder named "head" makes HEAD ambiguous on Windows
  return gitCommand(["diff", base, "--", ...paths], cwd);
}

/**
 * Parse git submodule status output into structured data
 */
function parseSubmoduleStatus(stdout: string, workspaceRoot: string): { name: string; path: string }[] {
  return stdout.split('\n')
    .filter(line => line.trim())
    .map(line => {
      // Match git submodule status line: [+-]<sha> <path> (<branch>)
      const match = line.match(/^\s*[+-]?([a-f0-9]+)\s+(.+?)(?:\s+\(.+\))?$/);
      if (match) {
        const submodulePath = path.resolve(workspaceRoot, match[2]);
        const submoduleName = path.basename(match[2]);
        return { name: submoduleName, path: submodulePath };
      }
      return null;
    })
    .filter((item): item is { name: string; path: string } => item !== null);
}

export function activate(context: vscode.ExtensionContext) {
  let disposable = vscode.commands.registerCommand(
    "extension.copyToLLM",
    async (uri?: vscode.Uri, selectedUris?: vscode.Uri[]) => {
      // If no parameters provided (hotkey usage), get explorer selection
      if (!uri && (!selectedUris || selectedUris.length === 0)) {
        selectedUris = await getExplorerSelection();
        if (!selectedUris || selectedUris.length === 0) {
          const active = vscode.window.activeTextEditor;
          if (active) {
            await copyFileToClipboard(active.document.fileName);
            return;
          }
          vscode.window.showWarningMessage(
            "Please select files in the Explorer first"
          );
          return;
        }
      }

      if (selectedUris && selectedUris.length > 0) {
        await copySelectedToLLM(selectedUris);
      } else if (uri && uri.scheme === "file") {
        try {
          const stats = fs.statSync(uri.fsPath);
          if (stats.isDirectory()) {
            await copyFolderToLLM([uri]);
          } else if (stats.isFile()) {
            await copyFileToClipboard(uri.fsPath);
          }
        } catch (err: any) {
          vscode.window.showErrorMessage(`Cannot access path: ${err.message}`);
        }
      }
    }
  );
  context.subscriptions.push(disposable);

  const copySel = vscode.commands.registerCommand(
    "extension.copySelectionToLLM",
    async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage("No active editor");
        return;
      }
      if (editor.selections.every((sel: vscode.Selection) => sel.isEmpty)) {
        vscode.window.showWarningMessage("Select text first");
        return;
      }

      const doc = editor.document;
      const langId = doc.languageId || "";
      const filePath = getDisplayPath(doc.fileName);

      const blocks = editor.selections.map((sel: vscode.Selection) => {
        const text = doc.getText(sel);
        const lines = `${sel.start.line + 1}-${sel.end.line + 1}`;
        return `${filePath}:${lines}\n\`\`\`${langId}\n${text}\n\`\`\``;
      });

      const content = blocks.join("\n\n");
      await vscode.env.clipboard.writeText(content);
      vscode.window.showInformationMessage("Selection copied to clipboard");
      await showPreview(content);
    }
  );
  context.subscriptions.push(copySel);

  const copyDiff = vscode.commands.registerCommand(
    "extension.copyDiffToLLM",
    async (...args: any[]) => {
      const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!wsFolder) {
        vscode.window.showWarningMessage("No open workspace - nothing to diff.");
        return;
      }

      try {
        await findGit();
      } catch (err: any) {
        vscode.window.showErrorMessage(err.message);
        return;
      }

      // Collect paths from SCM list to resource/resourceUri
      const flattened = args.length === 1 && Array.isArray(args[0])
        ? args[0]
        : args;
      const picked = flattened
        .map((r: any) => (r?.resourceUri ?? r)?.fsPath)
        .filter(Boolean);

      let allDiffs: string[] = [];
      // Repository folder -> first error message
      const errors = new Map<string, string>();
      const addError = (repo: string, err: Error) => {
        if (!errors.has(repo)) {
          errors.set(repo, err.message);
        }
      };

      // Submodule or workspace folder, all changes or one file; false: no diff
      const addDiff = async (submodule?: { name: string; path: string }, filePath?: string): Promise<boolean> => {
        const repo = submodule?.path ?? wsFolder;
        try {
          const stdout = await gitDiff(repo, filePath ? [path.relative(repo, filePath)] : []);
          if (stdout.trim()) {
            allDiffs.push(submodule ? `# Submodule: ${submodule.name}\n${stdout}` : stdout);
            return true;
          }
        } catch (err: any) {
          addError(repo, err);
        }
        return false;
      };

      if (picked.length > 0) {
        // Handle specific files/paths, including submodules
        for (const filePath of picked) {
          // Check if this file is in a submodule
          const { submodule, error } = await getSubmoduleInfo(wsFolder, filePath);
          const found = await addDiff(submodule, filePath);

          // Possible reason for no diff: file in a submodule Git did not list
          if (!found && error) {
            addError(wsFolder, error);
          }
        }
      } else {
        // No specific files selected, get all changes including submodules
        // Get main repository changes
        await addDiff();

        // Get submodule changes
        const { submodules, error } = await getSubmodules(wsFolder);
        if (error) {
          addError(wsFolder, error);
        }
        for (const submodule of submodules) {
          await addDiff(submodule);
        }
      }

      const reasons = [...errors.values()].join("; ");

      if (allDiffs.length === 0) {
        if (reasons) {
          vscode.window.showErrorMessage(`Git diff failed: ${reasons}`);
        } else {
          vscode.window.showInformationMessage("No changes to diff.");
        }
        return;
      }

      // Combine all diffs
      const combinedDiff = allDiffs.join("\n\n");
      const content = "```diff\n" + combinedDiff + "\n```";

      await vscode.env.clipboard.writeText(content);
      if (reasons) {
        vscode.window.showWarningMessage(`Git diff copied to clipboard, but Git failed in ${reasons}`);
      } else {
        vscode.window.showInformationMessage("Git diff copied to clipboard.");
      }
      await showPreview(content);
    }
  );
  context.subscriptions.push(copyDiff);
}

// Helper function to get submodule information for a given file path
// error: file in no listed submodule, list incomplete
async function getSubmoduleInfo(workspaceRoot: string, filePath: string): Promise<{ submodule?: { name: string; path: string }; error?: Error }> {
  const { submodules, error } = await getSubmodules(workspaceRoot);

  // Check if the file path is within any submodule
  for (const submodule of submodules) {
    if (filePath.startsWith(submodule.path + path.sep) || filePath === submodule.path) {
      return { submodule };
    }
  }

  return { error };
}

// Helper function to get all submodules
async function getSubmodules(workspaceRoot: string): Promise<{ submodules: { name: string; path: string }[]; error?: Error }> {
  let stdout: string;
  let error: Error | undefined;
  try {
    stdout = await gitCommand(["submodule", "status", "--recursive"], workspaceRoot);
  } catch (err: any) {
    // Git stops at a broken submodule: keep those listed before
    stdout = err.stdout ?? "";
    error = err;
  }

  // Folder missing (deleted, sparse checkout): nothing to diff, Git cannot start there
  const submodules = parseSubmoduleStatus(stdout, workspaceRoot)
    .filter(submodule => fs.existsSync(submodule.path));
  return { submodules, error };
}

async function getExplorerSelection(): Promise<vscode.Uri[] | undefined> {
  try {
    // Store current clipboard content to restore later
    const originalClipboard = await vscode.env.clipboard.readText();

    // Execute copy file path command to get selected files
    await vscode.commands.executeCommand("copyFilePath");
    const clipboardContent = await vscode.env.clipboard.readText();

    // Restore original clipboard content
    await vscode.env.clipboard.writeText(originalClipboard);

    if (clipboardContent && clipboardContent !== originalClipboard) {
      // Parse the clipboard content to get file paths
      const paths = clipboardContent
        .split("\n")
        .map((pathStr: string) => pathStr.trim())
        .filter((pathStr: string) => pathStr.length > 0);

      return paths.map((pathStr: string) => vscode.Uri.file(pathStr));
    }

    return undefined;
  } catch (error) {
    vscode.window.showErrorMessage(
      `Error getting explorer selection: ${error}`
    );
    return undefined;
  }
}

async function copySelectedToLLM(uris: vscode.Uri[]) {
  const directories: vscode.Uri[] = [];
  const files: vscode.Uri[] = [];

  for (const uri of uris) {
    try {
      const stats = fs.statSync(uri.fsPath);
      if (stats.isDirectory()) {
        directories.push(uri);
      } else if (stats.isFile()) {
        files.push(uri);
      }
    } catch {
      // Skip inaccessible paths
    }
  }

  let content = "";

  // Process directories
  for (const dir of directories) {
    const dirFiles = await getFilesByExtensions(dir.fsPath);
    content += await generateContent(dir.fsPath, dirFiles);
  }

  // Process individual files
  for (const file of files) {
    try {
      const fileContent = await fs.promises.readFile(file.fsPath, "utf-8");
      const label = getDisplayPath(file.fsPath);
      content += `${label}:\n\`\`\`\n${fileContent}\n\`\`\`\n\n`;
    } catch {
      // Skip unreadable files
    }
  }

  await vscode.env.clipboard.writeText(content);
  vscode.window.showInformationMessage("Content copied to clipboard");

  await showPreview(content);
}

async function copyFolderToLLM(uris: vscode.Uri[]) {
  let content = "";
  for (const uri of uris) {
    const files = await getFilesByExtensions(uri.fsPath);
    content += await generateContent(uri.fsPath, files);
  }

  await vscode.env.clipboard.writeText(content);
  vscode.window.showInformationMessage("Content copied to clipboard");

  await showPreview(content);
}

async function copyFileToClipboard(filePath: string) {
  try {
    const fileContent = await fs.promises.readFile(filePath, "utf-8");
    const label = getDisplayPath(filePath);
    const content = `${label}:\n\`\`\`\n${fileContent}\n\`\`\``;
    await vscode.env.clipboard.writeText(content);
    vscode.window.showInformationMessage("Content copied to clipboard");
  } catch (err: any) {
    vscode.window.showErrorMessage(`Cannot read file: ${err.message}`);
  }
}

async function getFilesByExtensions(dirPath: string): Promise<string[]> {
  const files: string[] = [];

  const config = vscode.workspace.getConfiguration("copyToLLM");
  const extensions = config.get<string[]>("extensions", [
    ".js",
    ".jsx",
    ".ts",
    ".tsx",
    ".mjs",
    ".cjs",
    ".html",
    ".htm",
    ".xml",
    ".ejs",
    ".pug",
    ".jade",
    ".twig",
    ".erb",
    ".mustache",
    ".latte",
    ".css",
    ".scss",
    ".sass",
    ".less",
    ".styl",
    ".json",
    ".jsonc",
    ".yaml",
    ".yml",
    ".toml",
    ".ini",
    ".env",
    ".md",
    ".markdown",
    ".txt",
    ".ex",
    ".exs",
    ".heex",
    ".leex",
    ".eex",
    ".vue",
    ".svelte",
    ".astro",
    ".py",
    ".rb",
    ".php",
    ".java",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
    ".cs",
    ".go",
    ".rs",
    ".swift",
    ".kt",
    ".kts",
    ".dart",
    ".sql",
    ".sh",
    ".bat",
    ".ps1",
    ".csv",
    ".tsv",
    ".cfg",
    ".conf",
    ".properties",
    ".ics",
  ]);
  const ignorePatterns = config.get<string[]>("ignore", []);
  const minimatchers = ignorePatterns.map(pattern => new Minimatch(pattern, { dot: true }));

  async function traverse(currentPath: string) {
    try {
      const entries = await fs.promises.readdir(currentPath, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        const fullPath = path.join(currentPath, entry.name);
        const relativePath = path.relative(dirPath, fullPath);

        let isIgnored = false;
        for (const matcher of minimatchers) {
          if (matcher.match(relativePath)) {
            isIgnored = true;
            break;
          }
        }
        if (isIgnored) {
          continue;
        }

        if (entry.isDirectory()) {
          await traverse(fullPath);
        } else if (entry.isFile()) {
          const fileExtension = path.extname(entry.name);
          if (extensions.includes(fileExtension)) {
            files.push(fullPath);
          }
        }
      }
    } catch {
      // Skip inaccessible directories
    }
  }
  await traverse(dirPath);
  return files;
}

async function generateContent(
  basePath: string,
  files: string[]
): Promise<string> {
  let content = "";
  for (const file of files) {
    try {
      const fileContent = await fs.promises.readFile(file, "utf-8");
      const label = getDisplayPath(file, basePath);
      content += `${label}:\n\`\`\`\n${fileContent}\n\`\`\`\n\n`;
    } catch {
      // Skip unreadable files
    }
  }
  return content;
}

function getDisplayPath(filePath: string, basePathOverride?: string): string {
  const config = vscode.workspace.getConfiguration("copyToLLM");
  const useRelative = config.get<boolean>("useRelativePaths", false);
  if (useRelative) {
    const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (wsFolder) {
      // Return path relative to workspace root, with Unix-style slashes
      return path.relative(wsFolder, filePath).replace(/\\/g, "/");
    }
  }
  // Default behavior: same as before
  if (basePathOverride) {
    const relativeToBase = path
      .relative(basePathOverride, filePath)
      .replace(/\\/g, "/");
    const baseName = path.basename(basePathOverride);
    return `${baseName}/${relativeToBase}`;
  } else {
    return path.basename(filePath);
  }
}

async function showPreview(content: string) {
  const show = vscode.workspace
    .getConfiguration("copyToLLM")
    .get<boolean>("showPreview", true);

  if (!show) {
    return;
  }

  const document = await vscode.workspace.openTextDocument({
    content: content,
    language: "markdown",
  });
  await vscode.window.showTextDocument(document);
}

export function deactivate() { }
