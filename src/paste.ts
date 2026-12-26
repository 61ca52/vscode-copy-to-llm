/**
 * Plans how to paste the answer of an LLM: finds the file that each diff or file in it means and computes the new
 * texts. Writes nothing.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { applyHunks } from "./apply";
import { findRepo, getSubmodules, git, isFolder, RepoCache } from "./git";
import { Hunk, Op } from "./parse";

export interface Change {
  // File after paste
  uri: vscode.Uri;
  // Old name of renamed file
  from?: vscode.Uri;
  // Undefined: new file. Renamed: text under old name
  before?: string;
  // Undefined: deleted file
  after?: string;
}

export interface Plan {
  changes: Change[];
  // Files with changes already in place
  present: string[];
  // Labels of blocks without known file
  ignored: string[];
  // One sentence each, path first
  errors: string[];
}

/**
 * Let the user choose a file, undefined if the user chose none. No options: a new file without a known folder.
 */
export type Ask = (label: string, options: vscode.Uri[]) => Promise<vscode.Uri | undefined>;

type DiffOp = Extract<Op, { kind: "diff" }>;
type Block = Extract<Op, { kind: "file" }>;
type ErrorOp = Extract<Op, { kind: "error" }>;

/**
 * Diff of one file whose paths are allowed
 */
interface Diff extends DiffOp {
  // New path, old one for deleted file
  name: string;
}

/**
 * File on disk or a place for a new one. Links must not lead out of root. No root: named by the user or checked before.
 */
interface Place {
  file: string;
  root?: string;
}

interface TextFile {
  // Without links: one file can have several names
  real: string;
  uri: vscode.Uri;
  // As in answer
  name: string;
  // Undefined: missing file
  text?: string;
  // Real path of file on disk with old text. Other than own: renamed
  origin?: string;
}

/**
 * Files in memory by real path. Every change gives a new map, so that a failed attempt leaves no trace.
 */
type Files = ReadonlyMap<string, TextFile>;

/**
 * What stays the same for a whole paste
 */
interface Context {
  ask: Ask;
  // Where command started: file or folder
  target?: string;
  folders: readonly vscode.WorkspaceFolder[];
  // Repositories of workspace folders
  repos: string[];
  // Where paths of a diff can start, best guess first
  roots: string[];
  // Slow: only if no other root fits
  findSubmodules: () => Promise<string[]>;
  // Files before paste, read once
  originals: Map<string, TextFile>;
}

/**
 * Find the files and compute their new texts. With errors, the plan must not be applied.
 */
export async function planPaste(ops: Op[], target: vscode.Uri | undefined, ask: Ask): Promise<Plan> {
  const context = await createContext(target, ask);
  const checked = ops.map(op => op.kind === "diff" ? checkDiff(op) : op);
  const withoutBase = checked.flatMap(op => op.kind === "diff" && op.base === undefined ? [op] : []);
  const ignored = new Set<string>();
  // Set: same repository missing for several files
  const errors = new Set<string>();
  let files: Files = new Map();
  let root: string | undefined;

  for (const op of checked) {
    try {
      if (op.kind === "error") {
        errors.add(op.message);
      } else if (op.kind === "diff") {
        // Not before loop: blocks above can change same files
        if (op === withoutBase[0]) {
          root = await findCommonRoot(context, files, withoutBase);
        }
        files = await addDiff(context, files, op, root);
      } else {
        const result = await addBlock(context, files, op);
        if (!result) {
          ignored.add(op.label);
        }
        files = result ?? files;
      }
    } catch (err) {
      errors.add((err as Error).message);
    }
  }
  return { ...compareFiles(context.originals, files), ignored: [...ignored], errors: [...errors] };
}

async function createContext(target: vscode.Uri | undefined, ask: Ask): Promise<Context> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const folderPaths = folders.map(({ uri }) => uri.fsPath);
  const cache: RepoCache = new Map();
  const repos = (await Promise.all(folderPaths.map(folder => findRoot(folder, folder, cache)))).flat();
  // Not absolute: never saved document
  const file = target && path.isAbsolute(target.fsPath) ? target.fsPath : undefined;
  const targetRepo = file === undefined ? [] : await findRoot(file, await isFolder(file) ? file : undefined, cache);

  let submodules: Promise<string[]> | undefined;
  const listSubmodules = async () => {
    const lists = await Promise.all(unique([...targetRepo, ...repos]).map(repo => getSubmodules(repo)));
    return unique(lists.flatMap(list => list.submodules));
  };
  return {
    ask,
    target: file,
    folders,
    repos,
    roots: unique([...targetRepo, ...repos, ...folderPaths]),
    findSubmodules: () => submodules ??= listSubmodules(),
    originals: new Map(),
  };
}

/**
 * Root of the repository of a file or folder, empty without a repository or Git. Git resolves links and subst drives,
 * but VS Code knows open documents only by the name in the workspace: keep that one.
 */
async function findRoot(file: string, folder: string | undefined, cache: RepoCache): Promise<string[]> {
  try {
    const { root, path: inside } = await findRepo(file, folder, cache);
    // One level up for each part
    const named = path.resolve(file, inside.replace(/[^/]+/g, ".."));
    return [!path.relative(await resolveLinks(named), await resolveLinks(root)) ? named : root];
  } catch {
    return [];
  }
}

function unique(files: string[]): string[] {
  // Not Set: on Windows, case can differ
  return files.filter((file, i) => files.findIndex(other => !path.relative(other, file)) === i);
}

/**
 * Path that must not be used. The text of an LLM is not trusted.
 */
class PathError extends Error {
  constructor(name: string) {
    super(`${name}: path not allowed.`);
  }
}

// Files in ".git" can start programs. Windows ignores dots and spaces at end, "git~1": short name
const FORBIDDEN = /^(\.\.|\.git|git~1)[. ]*$/i;

/**
 * Clean a path from the answer. Throws if it is absolute, leads upwards or into ".git", or has a colon.
 */
function checkPath(name: string): string {
  const cleaned = name.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  // Empty part: "/" at start or end. Colon: drive, or on Windows hidden stream of another file
  if (cleaned.includes(":") || cleaned.split("/").some(part => !part || FORBIDDEN.test(part))) {
    throw new PathError(cleaned);
  }
  return cleaned;
}

function checkDiff(op: DiffOp): Diff | ErrorOp {
  const check = (name?: string) => name === undefined ? undefined : checkPath(name);
  try {
    const name = checkPath(op.to ?? op.from ?? "");
    return { ...op, base: check(op.base), from: check(op.from), to: check(op.to), name };
  } catch (err) {
    return { kind: "error", message: (err as Error).message };
  }
}

/**
 * Path of a file without links. For a missing file, that of its nearest existing folder with the rest behind it.
 * Throws for a link whose target is missing.
 */
async function resolveLinks(file: string): Promise<string> {
  try {
    await fs.promises.lstat(file);
  } catch (err) {
    const folder = path.dirname(file);
    // ENOTDIR: file as parent
    if (folder !== file && /^(ENOENT|ENOTDIR)$/.test((err as NodeJS.ErrnoException).code ?? "")) {
      return path.join(await resolveLinks(folder), path.basename(file));
    }
    throw err;
  }
  return fs.promises.realpath(file);
}

/**
 * Real path of a place. Throws if a link leads out of its root or into ".git".
 */
async function checkPlace(name: string, { file, root = file }: Place): Promise<string> {
  const [real, realRoot] = await Promise.all([resolveLinks(file), resolveLinks(root)]).catch(() => {
    throw new PathError(name);
  });
  const inside = path.relative(realRoot, real);
  // Absolute: other drive
  if (path.isAbsolute(inside) || inside.split(path.sep).some(part => FORBIDDEN.test(part))) {
    throw new PathError(name);
  }
  return real;
}

/**
 * File in memory, read on first use. Every read goes through here, so that no link leads out of the root.
 */
async function loadFile({ originals }: Context, files: Files, name: string, place: Place): Promise<TextFile> {
  const real = await checkPlace(name, place);
  const known = files.get(real) ?? originals.get(real);
  if (known) {
    return { ...known, name };
  }
  const uri = vscode.Uri.file(place.file);
  const exists = await fs.promises.lstat(real).then(() => true, () => false);
  const file = { real, uri, name, ...(exists && { text: await readText(name, uri), origin: real }) };
  originals.set(real, file);
  return file;
}

async function readText(name: string, uri: vscode.Uri): Promise<string> {
  try {
    // Not from disk: unsaved changes count
    return (await vscode.workspace.openTextDocument(uri)).getText().replace(/\r\n/g, "\n");
  } catch {
    // Binary, over 50 MB or folder
    throw new Error(`${name}: VS Code cannot open it as text.`);
  }
}

/**
 * Real path of an existing file, without reading it. Undefined for a missing file or a folder.
 */
async function findFile(files: Files, file: string): Promise<string | undefined> {
  // Link without target: exists, loadFile refuses it
  const real = await resolveLinks(file).catch(() => undefined);
  if (real === undefined) {
    return file;
  }
  const known = files.get(real);
  const exists = known
    ? known.text !== undefined
    : await fs.promises.stat(real).then(stats => stats.isFile(), () => false);
  return exists ? real : undefined;
}

function replaceFile(files: Files, file: TextFile): Files {
  return new Map(files).set(file.real, file);
}

async function* getRoots({ roots, findSubmodules }: Context): AsyncIterable<string> {
  yield* roots;
  yield* await findSubmodules();
}

function inRoot(root: string, name: string): Place {
  return { file: path.join(root, name), root };
}

/**
 * Check whether a root contains the file of a diff, under its old or new name. A deleted file counts while it is in the
 * last commit: pasted twice, the diff would otherwise delete a file with the same name elsewhere.
 */
async function hasFile(files: Files, { from, to, name }: Diff, root: string): Promise<boolean> {
  const found = await Promise.all([from, to].map(file => file && findFile(files, path.join(root, file))));
  return found.some(Boolean)
    || (to === undefined && git(["cat-file", "-e", `HEAD:./${name}`], root).then(() => true, () => false));
}

/**
 * First root in which all diffs without a repository fit, undefined if there is none
 */
async function findCommonRoot(context: Context, files: Files, diffs: Diff[]): Promise<string | undefined> {
  for await (const root of getRoots(context)) {
    try {
      let result = files;
      // New and deleted files alone fit everywhere
      let exists = false;
      for (const diff of diffs) {
        exists ||= await hasFile(files, diff, root);
        result = await applyDiff(context, result, diff, name => inRoot(root, name));
      }
      if (exists) {
        return root;
      }
    } catch {
      // Next root
    }
  }
  return undefined;
}

/**
 * Find the file of a diff and change it in memory. The root is that of all diffs without a repository, if they have
 * one in common.
 */
async function addDiff(context: Context, files: Files, diff: Diff, commonRoot?: string): Promise<Files> {
  const { base, from, to, name } = diff;
  const root = base === undefined ? commonRoot : await findBase(context, base);
  if (root !== undefined) {
    return applyDiff(context, files, diff, file => inRoot(root, file));
  }
  const [first] = context.roots;
  if (from === undefined) {
    const place = first === undefined ? await askPlace(context, name, []) : inRoot(first, name);
    return applyDiff(context, files, diff, () => place);
  }

  // That of first root with this file or of first candidate
  let error: unknown;
  for await (const folder of getRoots(context)) {
    if (await hasFile(files, diff, folder)) {
      try {
        return await applyDiff(context, files, diff, file => inRoot(folder, file));
      } catch (err) {
        error ??= err;
      }
    }
  }

  // Not renamed: LLM that only knows labels uses them as paths
  const candidates = from === name ? await findCandidates(context, files, name) : [];
  const fitting: Place[] = [];
  for (const place of candidates) {
    try {
      await applyDiff(context, files, diff, () => place);
      fitting.push(place);
    } catch (err) {
      error ??= err;
    }
  }
  if (fitting.length > 0) {
    const place = await choosePlace(context, name, fitting);
    return applyDiff(context, files, diff, () => place);
  }

  if (error) {
    throw error;
  }
  if (to !== undefined) {
    throw new Error(`${from}: file not found.`);
  }
  // Already gone. No root: no place to check
  return first === undefined
    ? replaceFile(files, { real: name, uri: vscode.Uri.file(name), name })
    : applyDiff(context, files, diff, file => inRoot(first, file));
}

/**
 * Root of the repository in a header line. Throws if there is none, as for a submodule that is not initialized: Git
 * and paths would otherwise lead to the main repository.
 */
async function findBase({ folders, repos, findSubmodules }: Context, base: string): Promise<string> {
  const [first, ...rest] = base.split("/");
  const paths = folders.map(({ uri }) => uri.fsPath);
  const getNamed = (name: string) => folders.filter(folder => folder.name === name).map(({ uri }) => uri.fsPath);
  const places: Place[] = [
    ...getNamed(base).map(file => ({ file })),
    ...(folders.length > 1 && rest.length > 0 ? getNamed(first) : []).map(folder => inRoot(folder, rest.join("/"))),
    ...[...paths, ...repos].map(folder => inRoot(folder, base)),
    ...repos.filter(repo => path.basename(repo) === base).map(file => ({ file })),
  ];
  const place = places.find(({ file }) => fs.existsSync(path.join(file, ".git")));
  if (place) {
    await checkPlace(base, place);
    return place.file;
  }

  const submodules = (await findSubmodules()).filter(root => endsWith(root, base));
  if (submodules.length !== 1) {
    throw new Error(`${base}: repository not found.`);
  }
  return submodules[0];
}

/**
 * Check whether the last parts of a file or folder are those of a path from the answer
 */
function endsWith(file: string, name: string): boolean {
  return file.split(path.sep).join("/").endsWith(`/${name}`);
}

/**
 * Change the file of a diff in memory. Throws if the diff does not fit.
 */
async function applyDiff(
  context: Context,
  files: Files,
  { from, to, name, hunks }: Diff,
  getPlace: (name: string) => Place
): Promise<Files> {
  const load = (file: string) => loadFile(context, files, file, getPlace(file));
  // Before new name: both can be one file, its first name counts as old one
  const oldFile = await load(from ?? name);
  const file = await load(name);
  if (from === undefined) {
    const text = changeText(name, "", hunks);
    if (file.text !== undefined && file.text !== text) {
      throw new Error(`${name}: already exists with other content.`);
    }
    return replaceFile(files, { ...file, text });
  }
  if (to === undefined) {
    if (file.text !== undefined && hunks.length > 0 && changeText(name, file.text, hunks)) {
      throw new Error(`${name}: has other content than the diff.`);
    }
    return replaceFile(files, { ...file, text: undefined, origin: undefined });
  }

  // Windows, macOS: one file for "a.ts" and "A.ts", real path has name on disk. Folders keep their case
  const isSame = oldFile.real === file.real;
  const hasNewName = from === to
    || (isSame ? endsWith(file.real, path.posix.basename(to)) : oldFile.text === undefined);
  const source = hasNewName ? file : oldFile;
  if (source.text === undefined) {
    throw new Error(`${from}: file not found.`);
  }
  if (!hasNewName && !isSame && file.text !== undefined) {
    throw new Error(`${to}: already exists.`);
  }
  const text = changeText(source.name, source.text, hunks);
  if (hasNewName) {
    return replaceFile(files, { ...file, text });
  }
  const rest = isSame ? files : replaceFile(files, { ...oldFile, text: undefined, origin: undefined });
  return replaceFile(rest, { ...file, uri: vscode.Uri.file(getPlace(to).file), text, origin: oldFile.origin });
}

function changeText(name: string, text: string, hunks: Hunk[]): string {
  const result = applyHunks(text, hunks);
  if ("error" in result) {
    throw new Error(`${name}: change ${result.hunk + 1} of ${hunks.length} does not fit (${result.error}).`);
  }
  return result.text;
}

/**
 * Find the file of a block and replace it in memory. Undefined if the label is probably prose.
 */
async function addBlock(context: Context, files: Files, { label, unsure, content }: Block): Promise<Files | undefined> {
  try {
    const name = checkPath(label);
    const candidates = await findCandidates(context, files, name, unsure);
    if (unsure && candidates.length === 0) {
      return undefined;
    }
    const place = candidates.length > 0
      ? await choosePlace(context, name, candidates)
      : await findNewPlace(context, name);
    const file = await loadFile(context, files, name, place);
    return replaceFile(files, { ...file, text: replaceText(name, file.text, content) });
  } catch (err) {
    if (unsure && err instanceof PathError) {
      return undefined;
    }
    throw err;
  }
}

// Such as "// ... existing code ...", "{/* ... */}", "# ... rest", "<!-- ... -->", "-- ..."
const LEFT_OUT = /(\/\*|(^|[\s{<])(\/\/|!?--|[#;%]))[-!/*#;%]*\s*(\.{3}|\u2026)/;

/**
 * Text of a file after a block has replaced it. Throws if the block leaves out code that the file has.
 */
function replaceText(name: string, old: string | undefined, content: string): string {
  const oldLines = new Set(old?.split("\n").map(line => line.trim()));
  if (old !== undefined && content.split("\n").some(line => LEFT_OUT.test(line) && !oldLines.has(line.trim()))) {
    throw new Error(`${name}: the block leaves out code.`);
  }
  // Block always ends with newline, even if file does not
  return old && !old.endsWith("\n") ? content.replace(/\n+$/, "") : content.replace(/[^\n]$/, "$&\n");
}

/**
 * Existing files that a label can mean: at this path in a workspace folder, below the folder that it starts with, or
 * anywhere with this end of the path. Each file once, even if links give it several names.
 */
async function findCandidates(
  { folders, target }: Context,
  files: Files,
  label: string,
  unsure = false
): Promise<Place[]> {
  const [first, ...rest] = label.split("/");
  const named = rest.length > 0 ? folders.filter(folder => hasName(folder, first)) : [];
  const places: Place[] = [
    ...folders.map(({ uri }) => inRoot(uri.fsPath, label)),
    ...named.map(({ uri }) => inRoot(uri.fsPath, rest.join("/"))),
    ...getOverlaps(folders, label),
    ...(await searchFiles(label)).filter(({ file }) => endsWith(file, label)),
    // New files, not on disk yet. No text: deleted
    ...[...files.values()].flatMap(({ uri: { fsPath: file }, text }) =>
      text !== undefined && endsWith(file, label) ? [{ file }] : []
    ),
    // Outside of workspace
    ...(target !== undefined && endsWith(target, label) ? [{ file: target }] : []),
  ];
  const found = await Promise.all(places.map(({ file }) => findFile(files, file)));
  return places.filter((_place, i) => {
    const real = found[i];
    // Windows, macOS: "NOTICE" exists as "Notice" too, but probably prose
    return real !== undefined && found.indexOf(real) === i && (!unsure || endsWith(real, path.posix.basename(label)));
  });
}

/**
 * Check the name of a workspace folder. The label of a copied folder starts with the name on disk, which can differ
 * from that in the workspace.
 */
function hasName({ name, uri }: vscode.WorkspaceFolder, part: string): boolean {
  return name === part || path.basename(uri.fsPath) === part;
}

/**
 * Places for a path that starts above a workspace folder, such as "packages/a/src" for the folder "/repo/packages/a"
 */
function getOverlaps(folders: readonly vscode.WorkspaceFolder[], name: string): Place[] {
  const parts = name.split("/");
  return folders.flatMap(({ uri }) => parts.flatMap((_part, i) =>
    endsWith(uri.fsPath, parts.slice(0, i + 1).join("/")) ? [inRoot(uri.fsPath, parts.slice(i + 1).join("/"))] : []
  ));
}

/**
 * Files at a path at any depth of the workspace, without those in "node_modules". Some can have another name: a pattern
 * cannot contain names such as "[id]" exactly.
 */
async function searchFiles(name: string, suffix = ""): Promise<Required<Place>[]> {
  const pattern = `**/${name.replace(/[[\]{}*?!]/g, "?")}${suffix}`;
  return (await vscode.workspace.findFiles(pattern, "**/node_modules/**"))
    .flatMap(uri => {
      const root = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
      return root === undefined ? [] : [{ file: uri.fsPath, root }];
    })
    // VS Code returns them in random order
    .sort((a, b) => a.file < b.file ? -1 : 1);
}

/**
 * Choose one of several files: the only one in the target, otherwise the user decides
 */
async function choosePlace(context: Context, label: string, places: Place[]): Promise<Place> {
  const { target } = context;
  const inTarget = places.filter(({ file }) => target !== undefined && isInside(target, file));
  const [place] = [places, inTarget].find(list => list.length === 1) ?? [];
  return place ?? askPlace(context, label, places);
}

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  // Absolute: other drive
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

async function askPlace({ ask }: Context, label: string, places: Place[]): Promise<Place> {
  const uri = await ask(label, places.map(({ file }) => vscode.Uri.file(file)));
  if (!uri) {
    throw new Error(`${label}: no file chosen.`);
  }
  return places.find(({ file }) => !path.relative(file, uri.fsPath)) ?? { file: uri.fsPath };
}

/**
 * Place for a new file. VS Code creates missing folders.
 */
async function findNewPlace(context: Context, label: string): Promise<Place> {
  const { target, folders } = context;
  const targetFolder = target === undefined
    ? undefined
    : vscode.workspace.getWorkspaceFolder(vscode.Uri.file(target))?.uri.fsPath;
  const { dir, base } = path.posix.parse(label);
  if (!dir) {
    return target !== undefined && await isFolder(target)
      ? { file: path.join(target, label), root: targetFolder ?? target }
      : askPlace(context, label, []);
  }

  const home = targetFolder ?? folders[0]?.uri.fsPath;
  if (home === undefined) {
    return askPlace(context, label, []);
  }
  if (await isFolder(path.join(home, dir))) {
    return inRoot(home, label);
  }
  const [first, ...rest] = label.split("/");
  const named = folders.find(folder => hasName(folder, first));
  if (named) {
    return inRoot(named.uri.fsPath, rest.join("/"));
  }
  const matches = await findFolders(folders, dir);
  return matches.length === 1
    ? { file: path.join(matches[0].file, base), root: matches[0].root }
    : inRoot(home, label);
}

/**
 * Folders of the workspace whose path ends with a name. Empty ones are missing: VS Code only finds files.
 */
async function findFolders(folders: readonly vscode.WorkspaceFolder[], name: string): Promise<Place[]> {
  const found = new Map<string, Place>();
  for (const place of getOverlaps(folders, name)) {
    if (await isFolder(place.file)) {
      found.set(place.file, place);
    }
  }
  for (const { file, root } of await searchFiles(name, "/**")) {
    const parts = path.relative(root, file).split(path.sep);
    // All parents: name can occur twice in a path
    for (let i = 1; i < parts.length; i++) {
      const place = inRoot(root, parts.slice(0, i).join("/"));
      if (endsWith(place.file, name)) {
        found.set(place.file, place);
      }
    }
  }
  return [...found.values()];
}

/**
 * Compare the files in memory with those before the paste
 */
function compareFiles(originals: Files, files: Files): Pick<Plan, "changes" | "present"> {
  const getSource = ({ real, origin = real }: TextFile): TextFile | undefined => {
    // New name in use before, or old one again: two files instead of a renamed one
    const isRenamed = originals.get(real)?.text === undefined && files.get(origin)?.text === undefined;
    return originals.get(isRenamed ? origin : real);
  };
  const pairs = [...files.values()].map(file => ({ file, source: getSource(file) }));
  // Listed under their new names
  const moved = new Set(pairs.map(({ file, source }) => source?.real !== file.real && source?.real));

  const changes: Change[] = [];
  const present: string[] = [];
  for (const { file: { real, uri, name, text }, source } of pairs) {
    const from = text !== undefined && source?.uri.fsPath !== uri.fsPath ? source?.uri : undefined;
    if (moved.has(real)) {
      continue;
    }
    if (source?.text === text && !from) {
      present.push(name);
      continue;
    }
    changes.push({
      uri,
      ...(from && { from }),
      ...(source?.text !== undefined && { before: source.text }),
      ...(text !== undefined && { after: text }),
    });
  }
  return { changes, present };
}

/**
 * Edit that applies a plan without errors. VS Code ignores a rename that only changes the case: the caller has to use
 * workspace.fs.rename for it.
 */
export function toWorkspaceEdit({ changes }: Plan): vscode.WorkspaceEdit {
  const edit = new vscode.WorkspaceEdit();
  for (const { uri, from, before, after } of changes) {
    if (after === undefined) {
      edit.deleteFile(uri);
    } else if (before === undefined) {
      const eol = vscode.workspace.getConfiguration("files", uri).get<string>("eol", "auto");
      edit.createFile(uri, { contents: Buffer.from(after.replace(/\n/g, eol === "auto" ? os.EOL : eol)) });
    } else if (from) {
      edit.renameFile(from, uri);
      // File exists: only skips version check. New name open before: VS Code would refuse text edit
      edit.createFile(uri, { ignoreIfExists: true });
    }
  }
  // Together at end, empty if text stays: otherwise one undo skips closed files
  for (const { uri, before, after } of changes) {
    if (after !== undefined) {
      edit.replace(uri, ...getReplacement(before ?? after, after));
    }
  }
  return edit;
}

/**
 * Range from the first to the last changed line and its new text. Folding, breakpoints and cursors outside stay.
 */
function getReplacement(before: string, after: string): [vscode.Range, string] {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const count = Math.min(oldLines.length, newLines.length);
  let start = 0;
  // Last line never here: has no line break to replace
  while (start < count - 1 && oldLines[start] === newLines[start]) {
    start++;
  }
  let same = 0;
  while (same < count - start && oldLines[oldLines.length - 1 - same] === newLines[newLines.length - 1 - same]) {
    same++;
  }

  const lines = newLines.slice(start, newLines.length - same);
  if (same > 0) {
    return [new vscode.Range(start, 0, oldLines.length - same, 0), lines.map(line => `${line}\n`).join("")];
  }
  const last = oldLines.length - 1;
  return [new vscode.Range(start, 0, last, oldLines[last].length), lines.join("\n")];
}
