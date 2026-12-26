"use strict";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Minimatch } from "minimatch";
import { execFile } from "child_process";
import { promisify, TextDecoder } from "util";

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
    // -C instead of cwd: VS Code blocks UNC folders in cwd, Git returns them for network drives
    const { stdout } = await execFileAsync(await findGit(), ["-C", cwd, ...args], { maxBuffer: Infinity });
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
 * Start of every git diff call, overrides user settings such as color.ui and diff.noprefix
 */
const gitDiffArgs = [
  "-c", "core.quotepath=false",
  "-c", "diff.suppressBlankEmpty=false",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--submodule=short",
  // Submodule: only a moved commit, its changes have their own diff
  "--ignore-submodules=dirty",
  "-M",
  "-U3",
  "--inter-hunk-context=0",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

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
  const oldPaths = paths.length > 0 ? await getOldPaths(cwd, base) : new Map<string, string>();
  const groups = paths.map(file => {
    const oldPath = oldPaths.get(file);
    // Without old path, Git reports a new file
    return oldPath === undefined ? [file] : [oldPath, file];
  });
  let diff = "";
  for (const list of splitPaths(groups)) {
    // "--" even without paths: folder named "head" makes HEAD ambiguous on Windows
    diff += await gitCommand([...gitDiffArgs, base, "--", ...list], cwd);
  }
  return diff;
}

/**
 * Old path of each file renamed since base, by new path
 */
async function getOldPaths(cwd: string, base: string): Promise<Map<string, string>> {
  const oldPaths = new Map<string, string>();
  const fields = (await gitCommand([...gitDiffArgs, "--name-status", "-z", base, "--"], cwd)).split("\0");
  // <status> <path>, renamed: R<similarity> <old path> <new path>
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i].startsWith("R")) {
      oldPaths.set(fields[i + 2], fields[i + 1]);
      i++;
    }
  }
  return oldPaths;
}

/**
 * Untracked files as new files. With an error, the diff is incomplete.
 */
async function gitDiffUntracked(cwd: string, paths: string[]): Promise<{ diff: string; error?: Error }> {
  let error: Error | undefined;
  // Locked file, link to folder: keep other files
  const run = (args: string[]) => gitCommand(args, cwd).catch((err: Error) => {
    error ??= err;
    return "";
  });

  let names = "";
  for (const list of splitPaths(paths.map(file => [file]))) {
    names += await run(["ls-files", "--others", "--exclude-standard", "-z", "--", ...list]);
  }
  // "/" at end: other repository inside this one
  const files = names.split("\0").filter(name => name && !name.endsWith("/"));

  let diff = "";
  const batchSize = 8;
  for (let i = 0; i < files.length; i += batchSize) {
    const diffs = await Promise.all(files.slice(i, i + batchSize).map(file =>
      // "-": stdin, Git waits forever
      run([...gitDiffArgs, "--no-index", "--", "/dev/null", file === "-" ? "./-" : file])
    ));
    diff += diffs.join("");
  }
  return { diff, error };
}

/**
 * Split groups of paths into lists that fit on a command line. A group stays in one list.
 * Without groups, there is one empty list: one call for all files.
 * Windows allows 32,767 characters, including the program and its options.
 */
function splitPaths(groups: string[][]): string[][] {
  const lists: string[][] = [];
  let free = 0;
  for (const group of groups) {
    // Quotes and space around each path
    const length = group.join('" "').length + 3;
    if (length > free) {
      lists.push([]);
      free = 30000;
    }
    lists[lists.length - 1].push(...group);
    free -= length;
  }
  return lists.length > 0 ? lists : [[]];
}

interface Repo {
  root: string;
  // File inside repository, with slashes
  path: string;
  submodule: boolean;
}

/**
 * Find the repository of a file. Git runs in folder, by default the nearest existing folder above the file.
 * Pass a workspace folder or repository root as folder too: its parent belongs to another repository or to none.
 * The cache holds the output per folder, for one command.
 */
async function findRepo(file: string, folder?: string, cache = new Map<string, Promise<string>>()): Promise<Repo> {
  const cwd = folder ?? await nearestFolder(path.dirname(file));
  let lookup = cache.get(cwd);
  if (!lookup) {
    lookup = gitCommand(["rev-parse", "--show-toplevel", "--show-prefix", "--show-superproject-working-tree"], cwd);
    cache.set(cwd, lookup);
  }
  const [root, prefix, superproject] = (await lookup).split("\n");

  // Case as in file: Git prints case on disk, index can differ
  const end = toSlashes(`${cwd}/`).slice(-prefix.length);
  const inside = end.toLowerCase() === prefix.toLowerCase() ? end : prefix;
  return {
    root: path.resolve(root),
    // Not relative to root: Git resolves symlinks and subst drives there
    path: inside + toSlashes(path.relative(cwd, file)),
    submodule: Boolean(superproject),
  };
}

/**
 * The folder itself or the nearest existing one above it
 */
async function nearestFolder(folder: string): Promise<string> {
  const isFolder = await fs.promises.stat(folder).then(stats => stats.isDirectory(), () => false);
  const parent = path.dirname(folder);
  return isFolder || parent === folder ? folder : nearestFolder(parent);
}

function toSlashes(file: string): string {
  return file.split(path.sep).join("/");
}

/**
 * Path of a repository for its header, mainRoot is the repository of the first workspace folder
 */
function getRepoLabel(root: string, mainRoot?: string): string {
  const folder = vscode.workspace.workspaceFolders?.find(({ uri }) => !path.relative(uri.fsPath, root));
  if (folder) {
    return folder.name;
  }
  let label = vscode.workspace.asRelativePath(root);
  // Absolute: outside every workspace folder
  if (path.isAbsolute(label) && mainRoot) {
    label = toSlashes(path.relative(mainRoot, root));
  }
  return path.isAbsolute(label) || label.startsWith("..") ? path.basename(root) : label;
}

export function activate(context: vscode.ExtensionContext) {
  let disposable = vscode.commands.registerCommand(
    "extension.copyToLLM",
    async (uri?: vscode.Uri, selectedUris?: vscode.Uri[]) => {
      // If no parameters provided (hotkey usage), get explorer selection
      if (!uri && (!selectedUris || selectedUris.length === 0)) {
        selectedUris = await getExplorerSelection();
        const active = vscode.window.activeTextEditor?.document;
        // Also true without selection
        if (active && selectedUris.every(selected => isDocumentOf(active, selected))) {
          await copySelectedToLLM([], active);
          return;
        }
        if (selectedUris.length === 0) {
          vscode.window.showWarningMessage(
            "Please select files in the Explorer first"
          );
          return;
        }
      }

      if (selectedUris && selectedUris.length > 0) {
        await copySelectedToLLM(selectedUris);
      } else if (uri) {
        await copySelectedToLLM([uri]);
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
      const selections = editor.selections.filter((sel: vscode.Selection) => !sel.isEmpty);
      if (selections.length === 0) {
        vscode.window.showWarningMessage("Select text first");
        return;
      }

      const doc = editor.document;
      const langId = doc.languageId || "";
      const filePath = getDisplayPath(doc.uri);

      const blocks = selections.map((sel: vscode.Selection) => {
        const text = doc.getText(sel);
        // Whole lines selected: ends at start of next line
        const lastLine = sel.end.character === 0 && !sel.isSingleLine ? sel.end.line : sel.end.line + 1;
        const lines = `${sel.start.line + 1}-${lastLine}`;
        return `${filePath}:${lines}\n${fence(text, langId)}`;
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
      // Collect paths from SCM list to resource/resourceUri
      const flattened = args.length === 1 && Array.isArray(args[0])
        ? args[0]
        : args;
      const picked: string[] = flattened
        .map((r: any) => (r?.resourceUri ?? r)?.fsPath)
        .filter(Boolean);

      // Nothing selected: repository of "..." menu, otherwise all workspace folders
      const wsFolders = (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);
      const scmRoot: string | undefined = args[0]?.rootUri?.fsPath;
      const folders = scmRoot ? [scmRoot] : wsFolders;
      if (picked.length === 0 && folders.length === 0) {
        vscode.window.showWarningMessage("No open workspace - nothing to diff.");
        return;
      }

      try {
        await findGit();
      } catch (err: any) {
        vscode.window.showErrorMessage(err.message);
        return;
      }

      let allDiffs: string[] = [];
      // Repository folder -> first error message
      const errors = new Map<string, string>();
      const addError = (repo: string, err: Error) => {
        if (!errors.has(repo)) {
          errors.set(repo, err.message);
        }
      };

      // Repository root -> selected paths, none: all changes
      const repos = new Map<string, { submodule: boolean; paths: Set<string> }>();
      const addRepo = (root: string, submodule: boolean, filePath?: string) => {
        const repo = repos.get(root) ?? { submodule, paths: new Set<string>() };
        if (filePath !== undefined) {
          repo.paths.add(filePath);
        }
        repos.set(root, repo);
      };
      const cache = new Map<string, Promise<string>>();

      if (picked.length > 0) {
        for (const file of picked) {
          try {
            const repo = await findRepo(file, undefined, cache);
            addRepo(repo.root, repo.submodule, repo.path);
          } catch (err: any) {
            addError(path.dirname(file), err);
          }
        }
      } else {
        for (const folder of folders) {
          try {
            const { root, submodule } = await findRepo(folder, folder, cache);
            // Two workspace folders in one repository
            if (repos.has(root)) {
              continue;
            }
            addRepo(root, submodule);
            const { submodules, error } = await getSubmodules(root);
            submodules.forEach(submoduleRoot => addRepo(submoduleRoot, true));
            if (error) {
              addError(root, error);
            }
          } catch (err: any) {
            addError(folder, err);
          }
        }
      }

      // No repository: header for every diff
      const mainRoot = wsFolders.length > 0
        ? await findRepo(wsFolders[0], wsFolders[0], cache).then(repo => repo.root, () => undefined)
        : undefined;

      for (const [root, { submodule, paths }] of repos) {
        try {
          const tracked = await gitDiff(root, [...paths]);
          const { diff: untracked, error } = await gitDiffUntracked(root, [...paths]);
          if (error) {
            addError(root, error);
          }
          const diff = tracked + untracked;
          if (!diff.trim()) {
            continue;
          }
          if (root === mainRoot) {
            // First, no header: diff below a header belongs to that repository
            allDiffs.unshift(diff);
          } else {
            const kind = submodule ? "Submodule" : "Repository";
            allDiffs.push(`# ${kind}: ${getRepoLabel(root, mainRoot)}\n${diff}`);
          }
        } catch (err: any) {
          addError(root, err);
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
      const content = fence(combinedDiff, "diff");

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

/**
 * Roots of all initialized submodules, including nested ones. With an error, the list is incomplete.
 */
async function getSubmodules(root: string): Promise<{ submodules: string[]; error?: Error }> {
  let stdout: string;
  let error: Error | undefined;
  try {
    stdout = await gitCommand(["submodule", "status", "--recursive"], root);
  } catch (err: any) {
    // Git stops at a broken submodule: keep those listed before
    stdout = err.stdout ?? "";
    error = err;
  }

  const submodules: string[] = [];
  // <state><sha> <path> (<ref>), state "-": not initialized
  for (const [, state, name] of stdout.matchAll(/^([ +U])[0-9a-f]+ (.+?)(?: \([^ ]+\))?$/gm)) {
    const submodule = path.resolve(root, name);
    // "U" (conflict): maybe not initialized, without .git Git finds parent repository
    if (state !== "U" || fs.existsSync(path.join(submodule, ".git"))) {
      submodules.push(submodule);
    }
  }
  return { submodules, error };
}

/**
 * Files and folders selected in the Explorer, or without a selection the file of the active editor.
 * VS Code has no API for this, only the command copyFilePath, which writes the paths to the clipboard.
 */
async function getExplorerSelection(): Promise<vscode.Uri[]> {
  let copiedPaths = "";
  try {
    // Store current clipboard content to restore later
    const originalClipboard = await vscode.env.clipboard.readText();
    try {
      // Marker, not a path: stays without selection
      await vscode.env.clipboard.writeText("copy-to-llm:none");
      await vscode.commands.executeCommand("copyFilePath");
      copiedPaths = await vscode.env.clipboard.readText();
    } finally {
      await vscode.env.clipboard.writeText(originalClipboard);
    }
  } catch (error) {
    vscode.window.showErrorMessage(
      `Error getting explorer selection: ${error}`
    );
  }

  return copiedPaths
    .split(/\r?\n/)
    // Drops marker and names such as "Untitled-1"
    .filter(file => path.isAbsolute(file) && fs.existsSync(file))
    .map(file => vscode.Uri.file(file));
}

/**
 * Check whether a document holds the text of a file. User settings have the scheme "vscode-userdata".
 * An old version from Git or a notebook cell has the path of the file, but other text.
 */
function isDocumentOf(document: vscode.TextDocument, file: vscode.Uri): boolean {
  return ["file", "vscode-userdata"].includes(document.uri.scheme)
    // Not ===: on Windows, case can differ
    && !path.relative(document.uri.fsPath, file.fsPath);
}

/**
 * Number of files in one "Copy to LLM" run, without ignored files
 */
interface CopyCounts {
  copied: number;
  skipped: number;
}

/**
 * Copy files and folders, or the text of an open document
 */
async function copySelectedToLLM(uris: vscode.Uri[], document?: vscode.TextDocument) {
  const directories: vscode.Uri[] = [];
  const files: vscode.Uri[] = [];
  const counts: CopyCounts = { copied: 0, skipped: 0 };
  // Absolute paths: selected folders and files can overlap
  const copied = new Set<string>();

  for (const uri of uris) {
    try {
      const stats = uri.scheme === "file" ? fs.statSync(uri.fsPath) : undefined;
      if (stats?.isDirectory()) {
        directories.push(uri);
      } else if (stats?.isFile()) {
        files.push(uri);
      } else {
        // Not on disk or not a regular file
        counts.skipped++;
      }
    } catch {
      // Deleted or inaccessible
      counts.skipped++;
    }
  }

  let content = "";

  if (document) {
    const label = getDisplayPath(document.uri);
    content += `${label}:\n${fence(document.getText())}\n\n`;
    counts.copied++;
  }

  // filter: drive root ends with separator
  const depth = (dir: vscode.Uri) => dir.fsPath.split(path.sep).filter(Boolean).length;
  // Outer first: longer path in label
  directories.sort((a, b) => depth(a) - depth(b));

  // Process directories
  for (const dir of directories) {
    const dirFiles = await getFilesByExtensions(dir.fsPath, counts);
    content += await generateContent(dir.fsPath, dirFiles, counts, copied);
  }

  // Process individual files
  for (const file of files) {
    if (copied.has(file.fsPath)) {
      continue;
    }
    try {
      const fileContent = await readText(file);
      if (fileContent === undefined) {
        counts.skipped++;
        continue;
      }
      const label = getDisplayPath(file);
      content += `${label}:\n${fence(fileContent)}\n\n`;
      copied.add(file.fsPath);
      counts.copied++;
    } catch {
      counts.skipped++;
    }
  }

  await finishCopy(content, counts);
}

/**
 * End of a "Copy to LLM" run: write the clipboard, show the numbers, open the preview.
 * Without content, it only shows a warning.
 */
async function finishCopy(content: string, { copied, skipped }: CopyCounts) {
  if (!content) {
    vscode.window.showWarningMessage('Nothing to copy. Check "copyToLLM.extensions" and "copyToLLM.ignore".');
    return;
  }

  await vscode.env.clipboard.writeText(content);
  const files = copied === 1 ? "file" : "files";
  const note = skipped > 0 ? ` ${skipped} skipped: extension not configured or not readable.` : "";
  vscode.window.showInformationMessage(`Copied ${copied} ${files} to the clipboard.${note}`);

  await showPreview(content);
}

async function getFilesByExtensions(dirPath: string, counts: CopyCounts): Promise<string[]> {
  const files: string[] = [];

  const config = vscode.workspace.getConfiguration("copyToLLM");
  const extensions = config.get<string[]>("extensions", []).map(entry => entry.toLowerCase());
  const ignorePatterns = config.get<string[]>("ignore", []);
  const minimatchers = ignorePatterns.map(pattern =>
    // "/" at end never matches, matchBase: pattern without "/" matches at any depth
    new Minimatch(pattern.replace(/\/+$/, ""), { dot: true, matchBase: true })
  );

  async function traverse(currentPath: string) {
    try {
      const entries = await fs.promises.readdir(currentPath, {
        withFileTypes: true,
      });
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(currentPath));
      const roots = [
        // Same result for every clicked folder
        workspaceFolder?.uri.fsPath ?? dirPath,
        // Keeps older settings working
        dirPath,
      ];
      for (const entry of entries) {
        const fullPath = path.join(currentPath, entry.name);
        const relativePaths = roots.map(root => path.relative(root, fullPath));

        let isIgnored = false;
        for (const matcher of minimatchers) {
          if (relativePaths.some(relativePath => matcher.match(relativePath))) {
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
          const name = entry.name.toLowerCase();
          // Not extname: empty for .env and Dockerfile
          const isIncluded = extensions.some(extension =>
            name === extension || (extension.startsWith(".") && name.endsWith(extension))
          );
          if (isIncluded) {
            files.push(fullPath);
          } else {
            counts.skipped++;
          }
        }
      }
    } catch {
      // Unreadable folder: counts once, its files unknown
      counts.skipped++;
    }
  }
  await traverse(dirPath);
  return files;
}

async function generateContent(
  basePath: string,
  files: string[],
  counts: CopyCounts,
  copied: Set<string>
): Promise<string> {
  let content = "";
  for (const file of files) {
    try {
      const uri = vscode.Uri.file(file);
      if (copied.has(uri.fsPath)) {
        continue;
      }
      const fileContent = await readText(uri);
      if (fileContent === undefined) {
        counts.skipped++;
        continue;
      }
      const label = getDisplayPath(uri, basePath);
      content += `${label}:\n${fence(fileContent)}\n\n`;
      copied.add(uri.fsPath);
      counts.copied++;
    } catch {
      counts.skipped++;
    }
  }
  return content;
}

/**
 * Return the text of a file, including unsaved changes, or undefined if VS Code cannot open it as text.
 * An unreadable file throws an error.
 */
async function readText(uri: vscode.Uri): Promise<string | undefined> {
  const unsaved = vscode.workspace.textDocuments.find(document =>
    // Not toString: on Windows, case can differ
    document.isDirty && document.uri.scheme === uri.scheme && !path.relative(document.uri.fsPath, uri.fsPath)
  );
  if (unsaved) {
    return unsaved.getText();
  }

  const bytes = await fs.promises.readFile(uri.fsPath);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // NUL: UTF-16 or binary
    if (!text.includes("\0")) {
      return text;
    }
  } catch {
    // Not UTF-8
  }

  try {
    // Detects UTF-16, applies "files.encoding", too slow for every file
    return (await vscode.workspace.openTextDocument(uri)).getText();
  } catch {
    // Binary or over 50 MB
    return undefined;
  }
}

/**
 * Code block with a fence that content cannot close
 */
function fence(content: string, info = ""): string {
  let longest = 0;
  // Loop: Math.max(...runs) exceeds call stack on large files
  for (const run of content.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  const mark = "`".repeat(Math.max(3, longest + 1));
  return `${mark}${info}\n${content}${content.endsWith("\n") ? "" : "\n"}${mark}`;
}

function getDisplayPath(uri: vscode.Uri, basePathOverride?: string): string {
  const config = vscode.workspace.getConfiguration("copyToLLM");
  const useRelative = config.get<boolean>("useRelativePaths", false);
  if (useRelative) {
    // File opened before it exists: untitled too, path absolute
    if (uri.scheme === "untitled" && !path.isAbsolute(uri.path)) {
      return uri.path;
    }
    // Git side of diff editor, notebook cell: own scheme, in no workspace folder
    const file = vscode.workspace.getWorkspaceFolder(uri) ? uri : vscode.Uri.file(uri.fsPath);
    return vscode.workspace.getWorkspaceFolder(file)
      ? vscode.workspace.asRelativePath(file)
      : path.basename(file.fsPath);
  }
  // Default behavior: same as before
  if (basePathOverride) {
    const relativeToBase = path
      .relative(basePathOverride, uri.fsPath)
      .replace(/\\/g, "/");
    const baseName = path.basename(basePathOverride);
    return `${baseName}/${relativeToBase}`;
  } else {
    return path.basename(uri.fsPath);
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
