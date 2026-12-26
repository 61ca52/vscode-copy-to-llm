/**
 * Timeline view: create the diff of its entries
 */
import * as vscode from "vscode";
import { getFile } from "./diffEditor";
import {
  diffCommit, diffVersions, findRepo, findRepoOfCommit, getHistory, getPathHistory, isFolder, RepoCache, RepoDiff,
  Versions
} from "./git";

/**
 * Entry of the Timeline view, not in the public API
 */
export interface TimelineItem {
  // Commit or key of UNCOMMITTED
  id: string;
  timestamp: number;
}

/**
 * Entries "Staged Changes" and "Uncommitted Changes", in the order to apply them
 */
const UNCOMMITTED: Record<string, Versions | undefined> = {
  index: { from: "HEAD", to: "" },
  working: { from: "~" },
};

/**
 * Create the diffs of entries, oldest first in each repository. The URI is the file or folder that the view shows,
 * undefined for the whole workspace. With an error, the diffs are incomplete.
 */
export async function diffTimeline(
  items: TimelineItem[],
  uri: vscode.Uri | undefined,
  cache: RepoCache
): Promise<{ diffs: RepoDiff[]; error?: Error }> {
  const target = uri && await findTarget(getFile(uri), items, cache);

  // Repository root -> its entries
  const repos = new Map<string, { submodule: boolean; items: TimelineItem[] }>();
  for (const item of [...items].sort(compareTime)) {
    const { root, submodule } = target ?? await findRepoOfCommit(item.id, cache);
    const repo = repos.get(root) ?? { submodule, items: [] };
    repo.items.push(item);
    repos.set(root, repo);
  }

  const diffs: RepoDiff[] = [];
  let error: Error | undefined;
  for (const [root, repo] of repos) {
    let diff = "";
    for (const { id } of await sortItems(root, repo.items)) {
      const paths = target?.getPaths(id) ?? [];
      const versions = UNCOMMITTED[id];
      const result = versions
        ? await diffVersions(root, versions, paths)
        : { diff: await diffCommit(root, id, paths) };
      diff += result.diff;
      error ??= result.error;
    }
    if (diff) {
      diffs.push({ root, submodule: repo.submodule, diff });
    }
  }
  return { diffs, error };
}

interface Target {
  root: string;
  submodule: boolean;
  // Empty: whole repository
  getPaths: (id: string) => string[];
}

/**
 * Find the repository of the shown file or folder and its paths in each entry
 */
async function findTarget(file: string, items: TimelineItem[], cache: RepoCache): Promise<Target> {
  const folder = await isFolder(file) ? file : undefined;
  const { root, submodule, path } = await findRepo(file, folder, cache);
  const current = path ? [path] : [];
  // Before first commit, "git log" fails
  if (folder || !items.some(isCommit)) {
    return { root, submodule, getPaths: () => current };
  }

  const history = await getPathHistory(root, path);
  // Merge commit: not in history, any of the names
  const all = [...new Set([path, ...[...history.values()].flat()])];
  return { root, submodule, getPaths: id => UNCOMMITTED[id] ? current : history.get(id) ?? all };
}

/**
 * Sort the entries of one repository, oldest first
 */
async function sortItems(root: string, items: TimelineItem[]): Promise<TimelineItem[]> {
  const commits = items.filter(isCommit);
  const times = commits.map(({ timestamp }) => timestamp);
  // Same second, such as after a rebase: only Git knows the order
  const history = new Set(times).size < times.length
    ? await getHistory(root, commits.map(({ id }) => id), Math.min(...times))
    : [];
  const order = [...history, ...Object.keys(UNCOMMITTED)];
  return [...items].sort((a, b) => compareTime(a, b) || order.indexOf(a.id) - order.indexOf(b.id));
}

function compareTime(a: TimelineItem, b: TimelineItem): number {
  return a.timestamp - b.timestamp;
}

function isCommit({ id }: TimelineItem): boolean {
  return !UNCOMMITTED[id];
}
