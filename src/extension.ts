"use strict";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { Minimatch } from "minimatch";
import { TextDecoder } from "util";
import { diffEditor, EditorDiff, getDiffEditor } from "./diffEditor";
import { fence } from "./fence";
import {
  diffRepo, findGit, findRepo, findRepos, formatDiffs, getRepoFolder, Group, GROUPS, RepoCache, RepoDiff
} from "./git";
import { getPreviewText, pasteFromLLM, PREVIEW_SCHEME } from "./pasteCommand";
import { diffRevision } from "./revision";
import { diffTimeline, TimelineItem } from "./timeline";

export function activate(context: vscode.ExtensionContext) {
  const disposable = vscode.commands.registerCommand(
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
    async (...args: (DiffItem | DiffItem[] | undefined)[]) => {
      const editor = getDiffEditor(args);
      // undefined: clicked file changed meanwhile, copy nothing
      const items = args.flat();
      const files = items.flatMap(item => getFiles(item));
      // Command Palette: no arguments, all workspace folders
      const isPalette = args.length === 0;
      const folders = isPalette
        ? (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath)
        : items.flatMap(item => item?.rootUri?.fsPath ?? []);
      if (!editor && isPalette && folders.length === 0) {
        vscode.window.showWarningMessage("No open workspace - nothing to diff.");
        return;
      }

      try {
        await findGit();
      } catch (err: any) {
        vscode.window.showErrorMessage(err.message);
        return;
      }

      const cache: RepoCache = new Map();
      if (editor) {
        await finishDiff(await diffEditor(editor, cache).catch((error: Error) => ({ diffs: [], error })), cache);
        return;
      }

      // Repository folder -> first error message
      const errors = new Map<string, string>();
      const addError = (repo: string, err: Error) => {
        if (!errors.has(repo)) {
          errors.set(repo, err.message);
        }
      };

      // Repository root -> selected paths by group, "all" without paths: all changes
      const repos = new Map<string, { submodule: boolean; groups: Map<Group, Set<string>> }>();
      const addRepo = (root: string, submodule: boolean, group: Group = "all", filePath?: string) => {
        const repo = repos.get(root) ?? { submodule, groups: new Map<Group, Set<string>>() };
        const paths = repo.groups.get(group) ?? new Set<string>();
        if (filePath !== undefined) {
          paths.add(filePath);
        }
        repo.groups.set(group, paths);
        repos.set(root, repo);
      };
      const repoFolders = new Map<string, string>();

      for (const { file, group } of files) {
        // Editor: path can contain a link, only Git resolves it
        const folder = group && getRepoFolder(file, repoFolders);
        try {
          const repo = await findRepo(file, folder, cache);
          addRepo(repo.root, repo.submodule, group, repo.path);
        } catch (err: any) {
          addError(folder ?? path.dirname(file), err);
        }
      }
      (await findRepos(folders, cache, addError)).forEach((submodule, root) => addRepo(root, submodule));

      const diffs: RepoDiff[] = [];
      for (const [root, { submodule, groups }] of repos) {
        try {
          const { diff, error } = await diffRepo(root, groups);
          if (error) {
            addError(root, error);
          }
          if (diff) {
            diffs.push({ root, submodule, diff });
          }
        } catch (err: any) {
          addError(root, err);
        }
      }

      const reasons = [...errors.values()].join("; ");
      await finishDiff({ diffs, error: reasons ? new Error(reasons) : undefined }, cache);
    }
  );
  context.subscriptions.push(copyDiff);

  const copyTimelineDiff = vscode.commands.registerCommand(
    "extension.copyTimelineDiffToLLM",
    async (item?: TimelineItem, uri?: vscode.Uri, _source?: string, items?: TimelineItem[]) => {
      if (!item) {
        vscode.window.showWarningMessage(
          "Copying from the Timeline needs VS Code 1.143 or newer. "
            + "Open the entry and copy from the diff editor instead."
        );
        return;
      }
      const cache: RepoCache = new Map();
      const result = await diffTimeline(items ?? [item], uri, cache).catch((error: Error) => ({ diffs: [], error }));
      await finishDiff(result, cache);
    }
  );
  context.subscriptions.push(copyTimelineDiff);

  const copyRevisionDiff = vscode.commands.registerCommand(
    "extension.copyRevisionDiffToLLM",
    async (repository?: vscode.SourceControl) => {
      const rootUri = repository?.rootUri;
      if (!rootUri && !vscode.workspace.workspaceFolders?.length) {
        vscode.window.showWarningMessage("No open workspace - nothing to diff.");
        return;
      }
      const cache: RepoCache = new Map();
      const result = await diffRevision(rootUri, cache).catch((error: Error) => ({ diffs: [], error }));
      if (result) {
        await finishDiff(result, cache);
      }
    }
  );
  context.subscriptions.push(copyRevisionDiff);

  const paste = vscode.commands.registerCommand("extension.pasteFromLLM", pasteFromLLM);
  const previewTexts = vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
    provideTextDocumentContent: getPreviewText,
  });
  context.subscriptions.push(paste, previewTexts);
}

/**
 * End of every command that copies diffs: write the clipboard, show what is missing, open the preview.
 * Without a diff, it only shows the reason.
 */
async function finishDiff({ diffs, error, warning }: EditorDiff, cache: RepoCache) {
  if (diffs.length === 0) {
    if (error) {
      vscode.window.showErrorMessage(`Git diff failed: ${error.message}`);
    } else if (warning) {
      vscode.window.showWarningMessage(warning);
    } else {
      vscode.window.showInformationMessage("No changes to diff.");
    }
    return;
  }

  const content = await formatDiffs(diffs, cache);
  await vscode.env.clipboard.writeText(content);
  if (error) {
    vscode.window.showWarningMessage(`Git diff copied to clipboard, but Git failed in ${error.message}`);
  } else if (warning) {
    vscode.window.showWarningMessage(warning);
  } else {
    vscode.window.showInformationMessage("Git diff copied to clipboard.");
  }
  await showPreview(content);
}

/**
 * Argument of "Copy Git Diff to LLM": file, group or repository of the Source Control view, or the URI of an editor
 */
interface DiffItem {
  resourceUri?: vscode.Uri;
  // Index in GROUPS, not in public API
  resourceGroupType?: number;
  // Group: one of GROUPS
  id?: string;
  resourceStates?: vscode.SourceControlResourceState[];
  // Repository
  rootUri?: vscode.Uri;
  // Editor
  fsPath?: string;
}

/**
 * Files of one item with their group: none for a repository, no group for an editor
 */
function getFiles(item?: DiffItem): { file: string; group?: Group }[] {
  if (item?.resourceStates) {
    const group = GROUPS.find(id => id === item.id) ?? "all";
    return item.resourceStates.map(({ resourceUri }) => ({ file: resourceUri.fsPath, group }));
  }
  if (item?.resourceUri) {
    return [{ file: item.resourceUri.fsPath, group: GROUPS[item.resourceGroupType ?? -1] ?? "all" }];
  }
  return item?.fsPath ? [{ file: item.fsPath }] : [];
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
