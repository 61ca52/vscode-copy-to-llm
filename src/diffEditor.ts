/**
 * Diff editors: find the one to copy and create the diff that it shows
 */
import * as path from "path";
import * as vscode from "vscode";
import { diffTexts, diffVersions, findRepo, getEmptyTree, RepoCache, RepoDiff, Versions } from "./git";

interface Pair {
  original: vscode.Uri;
  modified: vscode.Uri;
}

interface DiffEditor {
  // Several files: only those with both sides
  pairs: Pair[];
  isMulti: boolean;
  label: string;
  // Several files, "..." menu: URI of the editor
  source?: vscode.Uri;
  // Context menu: clicked side of a file
  clicked?: vscode.Uri;
}

/**
 * Diff of an editor. The warning names what is missing, the error comes from Git.
 */
export interface EditorDiff {
  diffs: RepoDiff[];
  error?: Error;
  warning?: string;
}

/**
 * Diff editor that the command was started for, undefined without one. A key and the Command Palette pass no arguments,
 * the context menu passes the clicked side, the "..." menu the URI of the editor and its group.
 */
export function getDiffEditor(args: unknown[]): DiffEditor | undefined {
  const [uri, context] = args as [vscode.Uri?, { groupId?: number }?];
  const { activeTabGroup, all } = vscode.window.tabGroups;
  const active = readTab(activeTabGroup.activeTab);
  if (args.length === 0) {
    return active;
  }
  // Item of the Source Control view, undefined if gone
  if (!uri?.scheme) {
    return undefined;
  }

  if (context?.groupId === undefined) {
    // Diff outside the tab, such as in the editor margin
    if (!active || !(active.isMulti || hasSide(active.pairs[0], uri))) {
      return undefined;
    }
    return { ...active, clicked: uri };
  }

  // Click on "..." does not activate its group
  const editors = [active, ...all.map(({ activeTab }) => readTab(activeTab))].flatMap(editor => editor ?? []);
  return editors.find(({ isMulti, pairs }) => !isMulti && isSame(pairs[0].modified, uri))
    ?? { pairs: [], label: "", ...editors.find(({ isMulti }) => isMulti), isMulti: true, source: uri };
}

function readTab(tab?: vscode.Tab): DiffEditor | undefined {
  // Several files: textDiffs, not in public API
  const { original, modified, textDiffs } = (tab?.input ?? {}) as Partial<Pair> & { textDiffs?: Pair[] };
  const label = tab?.label ?? "";
  if (Array.isArray(textDiffs)) {
    return { pairs: textDiffs, isMulti: true, label };
  }
  return original && modified && { pairs: [{ original, modified }], isMulti: false, label };
}

function hasSide({ original, modified }: Pair, uri: vscode.Uri): boolean {
  return isSame(original, uri) || isSame(modified, uri);
}

/**
 * Check whether two URIs show the same version of a file. The scheme can differ: a notebook cell has its own.
 */
function isSame(a: vscode.Uri, b: vscode.Uri): boolean {
  // Not ===: on Windows, case can differ
  return a.query === b.query && !path.relative(a.fsPath, b.fsPath);
}

/**
 * Create the diff that an editor shows, or only that of the clicked file
 */
export async function diffEditor(editor: DiffEditor, cache: RepoCache): Promise<EditorDiff> {
  const comparison = await findVersions(editor, cache);
  if (comparison) {
    const { root, submodule, versions, paths } = comparison;
    const { diff, error } = await diffVersions(root, versions, paths);
    return { diffs: diff ? [{ root, submodule, diff }] : [], error };
  }
  if (editor.pairs.length > 0) {
    return diffPairs(editor, cache);
  }
  return {
    diffs: [],
    warning: "VS Code does not say which versions this editor shows. "
      + 'Start the command from the "..." menu of the editor.',
  };
}

interface Comparison {
  root: string;
  submodule: boolean;
  versions: Versions;
  // Empty: all files
  paths: string[];
}

/**
 * Versions in Git that an editor with several files compares. Undefined if they are unknown or the texts do not
 * come from the Git extension.
 */
async function findVersions(
  { pairs, isMulti, source, clicked }: DiffEditor,
  cache: RepoCache
): Promise<Comparison | undefined> {
  // First: pairs can belong to an editor in another group
  const named = source && parseSource(source);
  if (named) {
    const { root, submodule } = await findRepo(named.folder, named.folder, cache);
    return { root, submodule, versions: named.versions, paths: [] };
  }

  const clickedPair = clicked && pairs.find(pair => hasSide(pair, clicked));
  const pair = clickedPair ?? pairs[0];
  const versions = isMulti && pair ? parsePair(pair) : undefined;
  if (!versions) {
    return undefined;
  }

  // Renamed file: two paths
  const sides = clickedPair ? [clickedPair.modified, clickedPair.original] : [clicked ?? pair.modified];
  const files = await Promise.all(sides.map(side => findRepo(getFile(side), undefined, cache)));
  const [{ root, submodule }] = files;
  if (!clicked) {
    return { root, submodule, versions, paths: [] };
  }
  const { ref } = parseQuery(clicked);
  // Stash: untracked files in own commit
  if (versions.to && ref && ref !== versions.from) {
    versions.to = ref;
  }
  return { root, submodule, versions, paths: files.map(file => file.path) };
}

/**
 * Repository folder and versions in the URI of an editor with several files
 */
function parseSource(uri: vscode.Uri): { folder: string; versions: Versions } | undefined {
  const { historyItemId, historyItemParentId, repositoryUri, groupId, ref } = parseQuery(uri);
  if (historyItemId) {
    return { folder: uri.fsPath, versions: { from: historyItemParentId, to: historyItemId } };
  }
  // git-commit: VS Code 1.91. Only hashes: "stash@{0}" can mean another stash by now
  if (/^git-(stash|commit)$/.test(uri.scheme) && /^[0-9a-f]{40,64}$/.test(ref ?? "")) {
    return { folder: uri.fsPath, versions: { from: `${ref}^`, to: ref } };
  }
  // Group, such as "Staged Changes"
  if (repositoryUri && (groupId === "index" || groupId === "workingTree")) {
    const versions = groupId === "index" ? { from: "HEAD", to: "" } : { from: "~" };
    return { folder: vscode.Uri.parse(repositoryUri).fsPath, versions };
  }
  const [, folder, from, to] = /^(.*?)[\\/]([0-9a-f]{40,64})\.\.(.+)$/.exec(uri.path) ?? [];
  return to ? { folder, versions: { from, to } } : undefined;
}

/**
 * Versions of a pair, undefined if one of its sides is neither from the Git extension nor in the working tree
 */
function parsePair({ original, modified }: Pair): Versions | undefined {
  const from = original.scheme === "git" ? parseQuery(original).ref : undefined;
  const to = modified.scheme === "git" ? parseQuery(modified).ref : undefined;
  return from === undefined || (to === undefined && modified.scheme !== "file") ? undefined : { from, to };
}

function parseQuery(uri: vscode.Uri): Record<string, string | undefined> {
  try {
    return JSON.parse(uri.query) ?? {};
  } catch {
    // Empty or other format
    return {};
  }
}

/**
 * Path of the file that a URI stands for, such as one side of a pair
 */
export function getFile(uri: vscode.Uri): string {
  if (uri.scheme === "git") {
    return parseQuery(uri).path ?? uri.fsPath;
  }
  // ".git": appended by GitHub Pull Requests against linter warnings
  return uri.scheme === "file" ? uri.fsPath : uri.fsPath.replace(/\.git$/, "");
}

/**
 * Create the diff of the texts on both sides, including unsaved changes
 */
async function diffPairs({ pairs, isMulti, label, clicked }: DiffEditor, cache: RepoCache): Promise<EditorDiff> {
  const shown = clicked ? pairs.filter(pair => hasSide(pair, clicked)) : pairs;
  const unreadable: string[] = [];
  const groups: TextGroup[] = [];
  for (const pair of shown) {
    let sides: [Side, Side];
    try {
      sides = [await readSide(pair.original, cache), await readSide(pair.modified, cache)];
    } catch {
      // Binary, over 50 MB or gone
      unreadable.push(path.basename(getFile(pair.modified)));
      continue;
    }
    const [original, modified] = sides;
    const { root, submodule } = modified.root ? modified : original;
    // Same path twice, such as one file at several commits: own group, else one text replaces the other
    let group = groups.find(entry =>
      entry.root === root && !entry.original.has(original.path) && !entry.modified.has(modified.path)
    );
    if (!group) {
      group = { root, submodule, original: new Map(), modified: new Map() };
      groups.push(group);
    }
    if (original.text !== undefined) {
      group.original.set(original.path, original.text);
    }
    if (modified.text !== undefined) {
      group.modified.set(modified.path, modified.text);
    }
  }

  const diffs: RepoDiff[] = [];
  for (const { root, submodule, original, modified } of groups) {
    const diff = await diffTexts(original, modified);
    if (diff) {
      diffs.push({ root, submodule, diff });
    }
  }

  // Number of files at the end, such as "(3 files)"
  const total = Number(/\((\d+) [^()]*\)$/.exec(label)?.[1] ?? 0);
  const isIncomplete = isMulti && (clicked ? shown.length === 0 : total > pairs.length);
  const reasons: string[] = [];
  if (unreadable.length > 0) {
    reasons.push(`VS Code cannot open ${unreadable.join(", ")} as text.`);
  }
  if (isIncomplete) {
    reasons.push("VS Code does not tell extensions about new and deleted files in this editor.");
  }
  if (reasons.length > 0 && diffs.length > 0) {
    reasons.unshift(`Copied ${shown.length - unreadable.length} of ${isIncomplete ? total : shown.length} files.`);
  }
  return { diffs, warning: reasons.join(" ") };
}

/**
 * Texts to compare in one repository, by path
 */
interface TextGroup {
  root: string;
  submodule: boolean;
  original: Map<string, string>;
  modified: Map<string, string>;
}

interface Side {
  // Empty: in no repository
  root: string;
  submodule: boolean;
  // In the repository, without one only the name
  path: string;
  // Undefined: file does not exist in this version
  text?: string;
}

/**
 * Read one side of a pair. Throws if VS Code cannot open it as text.
 */
async function readSide(uri: vscode.Uri, cache: RepoCache): Promise<Side> {
  const file = getFile(uri);
  // Not absolute: never saved
  const repo = path.isAbsolute(file) ? await findRepo(file, undefined, cache).catch(() => undefined) : undefined;
  const isInside = repo && !path.isAbsolute(repo.path) && !repo.path.startsWith("..");
  const side = isInside ? repo : { root: "", submodule: false, path: path.basename(file) };

  // CRLF: with core.autocrlf only in working tree, not in commits
  const text = (await vscode.workspace.openTextDocument(uri)).getText().replace(/\r\n/g, "\n");
  return { ...side, text: text || !await isMissing(uri, side.root) ? text : undefined };
}

/**
 * Check whether a side without text stands for a file that does not exist, not for an empty one
 */
async function isMissing(uri: vscode.Uri, root: string): Promise<boolean> {
  if (uri.scheme === "git") {
    // First version of a file in the timeline: compared with empty tree
    return parseQuery(uri).ref === await getEmptyTree(root);
  }
  // Such as GitHub Pull Requests
  return uri.scheme !== "file";
}
