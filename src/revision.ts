/**
 * Commits, branches and stashes: let the user choose one and create its diff
 */
import * as vscode from "vscode";
import {
  diffBranch, diffCommit, diffStash, findRepo, findRepos, getCommits, getMainRoot, getRefs, getRepoLabel, getStashes,
  RepoCache, RepoDiff
} from "./git";

interface Revision extends vscode.QuickPickItem {
  // For Git: commit id, branch, tag or stash
  name: string;
}

interface Kind extends vscode.QuickPickItem {
  list: (root: string) => Promise<Revision[]>;
  diff: (root: string, name: string) => Promise<string>;
}

const KINDS: Kind[] = [
  { label: "Commit", list: listCommits, diff: (root, id) => diffCommit(root, id, []) },
  { label: "What another branch changed", list: listRefs, diff: (root, ref) => diffBranch(root, "HEAD", ref) },
  { label: "What the current branch changed", list: listRefs, diff: (root, ref) => diffBranch(root, ref, "HEAD") },
  { label: "Stash", list: listStashes, diff: diffStash },
];

/**
 * Create the diff of a chosen commit, branch or stash. Without the root of a repository, the user chooses that too.
 * Undefined if the user chose nothing.
 */
export async function diffRevision(
  rootUri: vscode.Uri | undefined,
  cache: RepoCache
): Promise<{ diffs: RepoDiff[] } | undefined> {
  const repo = rootUri ? await findRepo(rootUri.fsPath, rootUri.fsPath, cache) : await chooseRepo(cache);
  if (!repo) {
    return undefined;
  }
  const { root, submodule } = repo;
  const kind = await vscode.window.showQuickPick(KINDS, { placeHolder: "Choose what to copy" });
  if (!kind) {
    return undefined;
  }

  const revisions = await kind.list(root);
  if (revisions.length === 0) {
    vscode.window.showInformationMessage("Nothing to choose from.");
    return undefined;
  }
  const revision = await vscode.window.showQuickPick(revisions, { matchOnDescription: true, placeHolder: kind.label });
  if (!revision) {
    return undefined;
  }

  const diff = await kind.diff(root, revision.name);
  return { diffs: diff ? [{ root, submodule, diff }] : [] };
}

interface RepoItem extends vscode.QuickPickItem {
  root: string;
  submodule: boolean;
}

/**
 * Let the user choose a repository of the workspace, undefined if the user chose none. A single one needs no list.
 */
async function chooseRepo(cache: RepoCache): Promise<RepoItem | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath);
  const errors = new Map<string, string>();
  const repos = await findRepos(folders, cache, (folder, err) => errors.set(folder, err.message));
  if (repos.size === 0) {
    throw new Error([...errors.values()].join("; "));
  }
  // Other errors: folder in no repository, nothing to offer
  const reasons = [...repos.keys()].flatMap(root => errors.get(root) ?? []);
  if (reasons.length > 0) {
    vscode.window.showWarningMessage(`Submodules can be missing, because Git failed in ${reasons.join("; ")}`);
  }

  const mainRoot = await getMainRoot(cache);
  const items = [...repos].map(([root, submodule]) =>
    ({ label: getRepoLabel(root, mainRoot), description: root, root, submodule })
  );
  return items.length > 1 ? vscode.window.showQuickPick(items, { placeHolder: "Choose a repository" }) : items[0];
}

async function listCommits(root: string): Promise<Revision[]> {
  return (await getCommits(root)).map(([id, subject, author, age]) =>
    ({ name: id, label: subject, description: [id.slice(0, 7), author, age].join(", ") })
  );
}

async function listRefs(root: string): Promise<Revision[]> {
  return (await getRefs(root)).map(name => ({ name, label: name }));
}

async function listStashes(root: string): Promise<Revision[]> {
  return (await getStashes(root)).map(([name, subject]) => ({ name, label: subject, description: name }));
}
