/**
 * Everything around Git: the binary, repositories and submodules, creating and formatting diffs
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { execFile } from "child_process";
import { promisify } from "util";
import { fence } from "./fence";

const execFileAsync = promisify(execFile);

let gitPath: string | undefined;

/**
 * Find the Git binary once and return its absolute path.
 * With a bare name, Node on Windows prefers a git.exe in the workspace.
 */
export async function findGit(): Promise<string> {
  gitPath ??= await gitFromExtension() ?? await gitFromPath();
  if (!gitPath) {
    throw new Error('Git not found. Install Git or set "git.path".');
  }
  return gitPath;
}

interface GitApi {
  git?: { path: string };
  repositories?: { rootUri: vscode.Uri }[];
}

/**
 * API of the built-in Git extension, undefined without Git support
 */
async function getGitApi(): Promise<GitApi | undefined> {
  try {
    const extension = await vscode.extensions.getExtension("vscode.git")?.activate();
    return extension?.getAPI(1);
  } catch {
    // Git support disabled: getAPI throws
    return undefined;
  }
}

/**
 * Git path of the built-in Git extension, includes the "git.path" setting
 */
async function gitFromExtension(): Promise<string | undefined> {
  const file = (await getGitApi())?.git?.path;
  return file && path.isAbsolute(file) ? file : undefined;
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
 * Options before every subcommand: a path is never a pattern, and user settings do not change the output
 */
const GIT_ARGS = [
  "--literal-pathspecs",
  "-c", "core.quotepath=false",
  "-c", "diff.suppressBlankEmpty=false",
  "-c", "log.showSignature=false",
  "-c", "log.showRoot=true",
  "-c", "log.diffMerges=separate",
];

/**
 * Options of every call that prints a diff, override user settings such as color.ui and diff.noprefix
 */
export const DIFF_ARGS = [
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
 * Safely execute a git command with proper argument handling (no shell injection).
 * An exit code outside ok throws an error with the folder and the reason.
 */
export async function git(args: string[], cwd: string, ok = [0]): Promise<string> {
  try {
    // -C instead of cwd: VS Code blocks UNC folders in cwd, Git returns them for network drives
    const { stdout } = await execFileAsync(await findGit(), ["-C", cwd, ...GIT_ARGS, ...args], { maxBuffer: Infinity });
    return stdout;
  } catch (err: any) {
    if (ok.includes(err.code)) {
      return err.stdout;
    }
    // Skip warnings: Git prints "LF will be replaced by CRLF" before the error
    const lines: string[] = (err.stderr || err.message).trim().split("\n");
    const reason = lines.find(line => !line.startsWith("warning:")) ?? lines[0];
    err.message = `${cwd}: ${reason}`;
    throw err;
  }
}

interface Repo {
  root: string;
  // File inside repository, with slashes
  path: string;
  submodule: boolean;
}

/**
 * Output of the repository lookup per folder, for one command
 */
export type RepoCache = Map<string, Promise<string>>;

/**
 * Find the repository of a file. Git runs in folder, by default the nearest existing folder above the file.
 * Pass a workspace folder or repository root as folder too: its parent belongs to another repository or to none.
 */
export async function findRepo(file: string, folder?: string, cache: RepoCache = new Map()): Promise<Repo> {
  const cwd = folder ?? await nearestFolder(path.dirname(file));
  let lookup = cache.get(cwd);
  if (!lookup) {
    lookup = git(["rev-parse", "--show-toplevel", "--show-prefix", "--show-superproject-working-tree"], cwd);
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
  const parent = path.dirname(folder);
  return parent === folder || await isFolder(folder) ? folder : nearestFolder(parent);
}

export async function isFolder(file: string): Promise<boolean> {
  return fs.promises.stat(file).then(stats => stats.isDirectory(), () => false);
}

/**
 * Nearest folder with ".git" above a file of the Source Control view, otherwise the root of the drive.
 * As folder for findRepo, it saves a Git process for every other folder of the repository.
 */
export function getRepoFolder(file: string, cache: Map<string, string>): string {
  const folder = path.dirname(file);
  let repoFolder = cache.get(folder);
  if (repoFolder === undefined) {
    const isLast = folder === file || fs.existsSync(path.join(folder, ".git"));
    repoFolder = isLast ? folder : getRepoFolder(folder, cache);
    cache.set(folder, repoFolder);
  }
  return repoFolder;
}

function toSlashes(file: string): string {
  return file.split(path.sep).join("/");
}

/**
 * Roots of all initialized submodules, including nested ones. With an error, the list is incomplete.
 */
export async function getSubmodules(root: string): Promise<{ submodules: string[]; error?: Error }> {
  let stdout: string;
  let error: Error | undefined;
  try {
    stdout = await git(["submodule", "status", "--recursive"], root);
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
 * Repositories of folders and their submodules, each only once, by root: true for a submodule.
 * onError gets the folder in which Git failed. For a root in the result, only some of its submodules are missing.
 */
export async function findRepos(
  folders: string[],
  cache: RepoCache,
  onError: (folder: string, err: Error) => void
): Promise<Map<string, boolean>> {
  const repos = new Map<string, boolean>();
  for (const folder of folders) {
    try {
      const { root, submodule } = await findRepo(folder, folder, cache);
      // Two folders in one repository, submodule selected with its parent
      if (repos.has(root)) {
        continue;
      }
      repos.set(root, submodule);
      const { submodules, error } = await getSubmodules(root);
      submodules.forEach(submoduleRoot => repos.set(submoduleRoot, true));
      if (error) {
        onError(root, error);
      }
    } catch (err: any) {
      onError(folder, err);
    }
  }
  return repos;
}

/**
 * Find the repository that contains a commit
 */
export async function findRepoOfCommit(id: string, cache: RepoCache): Promise<Repo> {
  for await (const folder of getRepoFolders()) {
    const hasCommit = await git(["cat-file", "-e", `${id}^{commit}`], folder).then(() => true, () => false);
    if (hasCommit) {
      return findRepo(folder, folder, cache);
    }
  }
  throw new Error(`${id}: not in any repository`);
}

/**
 * Folders of all known repositories: first those open in the Git extension, which can lie below a workspace folder,
 * then the workspace folders with their submodules
 */
async function* getRepoFolders(): AsyncIterable<string> {
  for (const { rootUri } of (await getGitApi())?.repositories ?? []) {
    yield rootUri.fsPath;
  }
  for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
    yield uri.fsPath;
    yield* (await getSubmodules(uri.fsPath)).submodules;
  }
}

/**
 * Groups of the Source Control view: ids in the order of "resourceGroupType"
 */
export const GROUPS = ["merge", "index", "workingTree", "untracked"] as const;

/**
 * Group of the changes to copy, "all" for staged and unstaged changes together
 */
export type Group = typeof GROUPS[number] | "all";

/**
 * Diff of one repository from the paths of each group; the group "all" without paths means all changes.
 * Staged changes come before unstaged ones, so that both can be applied. With an error, the diff is incomplete.
 */
export async function diffRepo(root: string, groups: Map<Group, Set<string>>): Promise<{ diff: string; error?: Error }> {
  const diffs = { all: "", merge: "", index: "", workingTree: "", untracked: "" };
  let error: Error | undefined;
  for (const [group, paths] of groups) {
    const result = await diffGroup(root, group, [...paths]);
    diffs[group] = result.diff;
    error ??= result.error;
  }

  // Against HEAD: first, a title above would be wrong
  const combined = diffs.all + diffs.merge;
  const staged = diffs.index;
  const unstaged = diffs.workingTree + diffs.untracked;
  if (!staged || !unstaged) {
    return { diff: combined + staged + unstaged, error };
  }
  const parts = [combined, `# Staged changes\n${staged}`, `# Unstaged changes\n${unstaged}`];
  return { diff: parts.filter(Boolean).join("\n"), error };
}

/**
 * Diff of one group; no paths means the whole repository. With an error, the diff is incomplete.
 */
async function diffGroup(root: string, group: Group, paths: string[]): Promise<{ diff: string; error?: Error }> {
  switch (group) {
    case "merge":
      // Without HEAD: combined format, no tool applies it
      return { diff: await diffTracked(root, [await getHead(root)], paths) };
    case "index":
      return { diff: await diffTracked(root, ["--cached"], paths) };
    case "untracked":
      return diffUntracked(root, paths);
    default:
      // Git extension lists untracked files here too by default
      return diffWorkingTree(root, group === "all" ? [await getHead(root)] : [], paths);
  }
}

/**
 * Two versions of a repository to compare: revisions, or for the index what the Git extension writes in its URIs
 */
export interface Versions {
  // "~": index. Undefined: before first commit
  from?: string;
  // Empty: index. Undefined: working tree
  to?: string;
}

/**
 * Diff of two versions; no paths means the whole repository. With an error, the diff is incomplete.
 */
export async function diffVersions(
  root: string,
  { from, to }: Versions,
  paths: string[]
): Promise<{ diff: string; error?: Error }> {
  const start = from ?? await getEmptyTree(root);
  if (to === undefined) {
    return diffWorkingTree(root, start === "~" ? [] : [start], paths);
  }
  if (to === "") {
    // HEAD is the default, naming it fails before first commit
    return { diff: await diffTracked(root, start === "HEAD" ? ["--cached"] : ["--cached", start], paths) };
  }
  // Stash: untracked files in own commit, only "stash show" adds them
  if (paths.length === 0 && (await git(["stash", "list", "--format=%H%n%gd"], root)).split("\n").includes(to)) {
    return { diff: await diffStash(root, to) };
  }
  return { diff: await diffTracked(root, [start, to], paths) };
}

/**
 * Diff of a stash with its untracked files, needs Git 2.32
 */
export async function diffStash(root: string, stash: string): Promise<string> {
  return git(["stash", "show", "-p", "--include-untracked", ...DIFF_ARGS, stash], root);
}

/**
 * Diff of all commits of a branch since it separated from another one
 */
export async function diffBranch(root: string, other: string, branch: string): Promise<string> {
  return diffTracked(root, [`${other}...${branch}`], []);
}

/**
 * Diff of a commit, for a merge to its first parent; no paths means the whole repository
 */
export async function diffCommit(root: string, id: string, paths: string[]): Promise<string> {
  return git(["show", "--format=", "-m", "--first-parent", ...DIFF_ARGS, id, "--", ...paths], root);
}

/**
 * Latest 200 commits of the current branch, each with id, subject, author and age
 */
export async function getCommits(root: string): Promise<string[][]> {
  // 1: no commit yet, "git log" fails
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], root, [0, 1]);
  return head ? getRows(root, ["log", "-n", "200", "--format=%H%x00%s%x00%an%x00%ar"]) : [];
}

/**
 * Names of all branches and tags, latest commit first
 */
export async function getRefs(root: string): Promise<string[]> {
  const rows = await getRows(root, [
    "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads", "refs/remotes", "refs/tags",
  ]);
  // Tag "--output=x" from remote: "git diff" writes that file
  return rows.flat().filter(name => !name.startsWith("-"));
}

/**
 * Stashes, each with name and description
 */
export async function getStashes(root: string): Promise<string[][]> {
  return getRows(root, ["stash", "list", "--format=%gd%x00%gs"]);
}

/**
 * Output of a list command: one row per line, fields separated by NUL
 */
async function getRows(root: string, args: string[]): Promise<string[][]> {
  // slice: empty text after last line break
  return (await git(args, root)).split("\n").slice(0, -1).map(line => line.split("\0"));
}

/**
 * Paths of a file by commit: its name at that time, for a rename the old and the new one. Merge commits are missing.
 */
export async function getPathHistory(root: string, file: string): Promise<Map<string, string[]>> {
  const paths = new Map<string, string[]>();
  const log = await git(["log", ...DIFF_ARGS, "--follow", "--name-status", "-z", "--format=%H", "--", file], root);
  // <commit> <status> <path>, renamed: R<similarity> <old path> <path>, copied: C<similarity> <other file> <path>
  const entries = log.matchAll(/([0-9a-f]{40,64})\0\n(?:R\d+\0([^\0]+)|C\d+\0[^\0]+|[A-Z])\0([^\0]+)/g);
  for (const [, id, oldPath, newPath] of entries) {
    paths.set(id, oldPath === undefined ? [newPath] : [oldPath, newPath]);
  }
  return paths;
}

/**
 * Commits with their ancestors since a time in milliseconds, parents first
 */
export async function getHistory(root: string, commits: string[], since: number): Promise<string[]> {
  const maxAge = `--max-age=${Math.floor(since / 1000)}`;
  return (await git(["rev-list", "--topo-order", "--reverse", maxAge, ...commits], root)).split("\n");
}

/**
 * Diff of texts by their path in the repository. A path in only one of the maps is a new or deleted file.
 */
export async function diffTexts(original: Map<string, string>, modified: Map<string, string>): Promise<string> {
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "copy-to-llm-"));
  try {
    for (const [side, texts] of [["a", original], ["b", modified]] as const) {
      // Also without texts: Git needs both folders
      await fs.promises.mkdir(path.join(folder, side));
      for (const [name, text] of texts) {
        const file = path.join(folder, side, name);
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(file, text);
      }
    }

    const args = [
      "-c", "core.autocrlf=false",
      // Paths longer here than in repository: above 260 characters, Git on Windows fails
      "-c", "core.longpaths=true",
      "diff", ...DIFF_ARGS, "--no-index", "--no-prefix", "a", "b",
    ];
    const diff = await git(args, folder).catch((err: Error & { code?: number; stdout?: string }) => {
      // 1: differences found, without output an unreadable file
      if (err.code === 1 && err.stdout) {
        return err.stdout;
      }
      throw err;
    });
    // Folder names serve as prefixes: wrong only for new, deleted and renamed files
    return diff
      .replace(/^diff --git [ab]\/(.+) [ab]\/(.+)$/gm, "diff --git a/$1 b/$2")
      .replace(/^rename (from|to) [ab]\//gm, "rename $1 ");
  } finally {
    // Retry: virus scanner can lock new files
    await fs.promises.rm(folder, { recursive: true, maxRetries: 3 });
  }
}

/**
 * Id of the last commit, before the first commit that of the empty tree
 */
async function getHead(cwd: string): Promise<string> {
  // 1: no commit yet
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD"], cwd, [0, 1]);
  return head.trim() || getEmptyTree(cwd);
}

/**
 * Id of the tree without files, stands for the version before the first commit
 */
export async function getEmptyTree(cwd: string): Promise<string> {
  return (await git(["hash-object", "-t", "tree", "/dev/null"], cwd)).trim();
}

/**
 * Changes up to the working tree, untracked files as new files. The target is a commit or, for unstaged changes, empty.
 * With an error, the diff is incomplete.
 */
async function diffWorkingTree(
  root: string,
  target: string[],
  paths: string[]
): Promise<{ diff: string; error?: Error }> {
  const tracked = await diffTracked(root, target, paths);
  const { diff, error } = await diffUntracked(root, await getUntracked(root, paths));
  return { diff: tracked + diff, error };
}

/**
 * Changes of tracked files. The target is "--cached", one or two commits or, for unstaged changes, empty.
 */
async function diffTracked(cwd: string, target: string[], paths: string[]): Promise<string> {
  const oldPaths = paths.length > 0 ? await getOldPaths(cwd, target) : new Map<string, string>();
  const groups = paths.map(file => {
    const oldPath = oldPaths.get(file);
    // Without old path, Git reports a new file
    return oldPath === undefined ? [file] : [oldPath, file];
  });
  let diff = "";
  for (const list of splitPaths(groups)) {
    diff += await git(["diff", ...DIFF_ARGS, ...target, "--", ...list], cwd);
  }
  return diff;
}

/**
 * Old path of each renamed file, by new path
 */
async function getOldPaths(cwd: string, target: string[]): Promise<Map<string, string>> {
  const oldPaths = new Map<string, string>();
  const fields = (await git(["diff", ...DIFF_ARGS, "--name-status", "-z", ...target, "--"], cwd)).split("\0");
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
 * Untracked files among the paths; no paths means the whole repository
 */
async function getUntracked(cwd: string, paths: string[]): Promise<string[]> {
  let names = "";
  for (const list of splitPaths(paths.map(file => [file]))) {
    names += await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...list], cwd);
  }
  // "/" at end: other repository inside this one
  return names.split("\0").filter(name => name && !name.endsWith("/"));
}

/**
 * Untracked files as new files. With an error, the diff is incomplete.
 */
async function diffUntracked(cwd: string, files: string[]): Promise<{ diff: string; error?: Error }> {
  let error: Error | undefined;
  const diffFile = async (file: string) => {
    // "-": stdin, Git waits forever
    const args = ["--no-index", "--", "/dev/null", file === "-" ? "./-" : file];
    // 1: differences found
    const diff = await git(["diff", ...DIFF_ARGS, ...args], cwd, [0, 1]).catch((err: Error) => {
      // Locked file: keep other files
      error ??= err;
      return "";
    });
    if (!diff) {
      // Also 1: file gone, link to folder
      error ??= new Error(`${cwd}: cannot read ${file}`);
    }
    return diff;
  };

  let diff = "";
  const batchSize = 8;
  for (let i = 0; i < files.length; i += batchSize) {
    diff += (await Promise.all(files.slice(i, i + batchSize).map(diffFile))).join("");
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

export interface RepoDiff {
  // Empty: files in no repository
  root: string;
  submodule: boolean;
  diff: string;
}

/**
 * Join the diffs of several repositories in one code block. The repository of the first workspace folder comes first
 * and has no header, because a diff below a header belongs to that repository.
 */
export async function formatDiffs(parts: RepoDiff[], cache?: RepoCache): Promise<string> {
  // Undefined: header for every diff
  const mainRoot = await getMainRoot(cache);

  // Files in no repository: nothing to name
  const hasHeader = ({ root }: RepoDiff) => root !== "" && root !== mainRoot;
  const main = parts.filter(part => !hasHeader(part)).map(({ diff }) => diff);
  const others = parts.filter(hasHeader).map(({ root, submodule, diff }) => {
    const kind = submodule ? "Submodule" : "Repository";
    return `# ${kind}: ${getRepoLabel(root, mainRoot)}\n${diff}`;
  });
  return fence([...main, ...others].join("\n\n"), "diff");
}

/**
 * Repository of the first workspace folder, undefined if that folder is in none
 */
export async function getMainRoot(cache?: RepoCache): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return folder !== undefined
    ? findRepo(folder, folder, cache).then(repo => repo.root, () => undefined)
    : undefined;
}

/**
 * Path of a repository for its header and for lists, mainRoot is the repository of the first workspace folder
 */
export function getRepoLabel(root: string, mainRoot?: string): string {
  const folder = vscode.workspace.workspaceFolders?.find(({ uri }) => !path.relative(uri.fsPath, root));
  if (folder) {
    return folder.name;
  }
  let label = vscode.workspace.asRelativePath(root);
  // Absolute: outside every workspace folder
  if (path.isAbsolute(label) && mainRoot) {
    label = toSlashes(path.relative(mainRoot, root));
  }
  // Empty: mainRoot itself, above its workspace folder
  return !label || path.isAbsolute(label) || label.startsWith("..") ? path.basename(root) : label;
}
