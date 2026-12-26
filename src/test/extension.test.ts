/**
 * Runs every command on files and Git repositories in a temporary folder
 */
import { strict as assert } from "assert";
import { execFileSync } from "child_process";
import * as fs from "fs";
import { after, beforeEach, test } from "node:test";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import type * as vscode from "vscode";
// Before extension: replaces its "vscode" module
import * as mock from "./mock";
import { activate } from "../extension";
import type { TimelineItem } from "../timeline";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "copy-to-llm-"));
after(() => fs.rmSync(temp, { recursive: true }));

// Git hook sets GIT_DIR, GIT_INDEX_FILE: tests would write to its repository
for (const name of git(temp, "rev-parse", "--local-env-vars").split("\n")) {
  delete process.env[name];
}
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = write("gitconfig", [
  "[user]",
  "name = Test",
  "email = test@example.com",
  '[protocol "file"]',
  "allow = always",
].join("\n"));

activate({ subscriptions: [] } as unknown as vscode.ExtensionContext);

const EMPTY_TREE = git(temp, "hash-object", "-t", "tree", "/dev/null").trim();
mock.providers.set("git", uri => {
  const { path: file, ref } = JSON.parse(uri.query);
  const version = ref === "~" ? "" : ref;
  return ref === EMPTY_TREE ? "" : git(path.dirname(file), "show", `${version}:./${path.basename(file)}`);
});
mock.providers.set("review", uri => JSON.parse(uri.query).text);

beforeEach(() => openEditors(undefined));

function git(cwd: string, ...args: string[]): string {
  // stdio: stderr in error message, not on screen
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
}

/**
 * Write a file, given relative to the temporary folder, and return its absolute path
 */
function write(name: string, text: string): string {
  const file = path.join(temp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/**
 * Create a repository with the committed files "a.txt" and "b.txt" and return its folder
 */
function createRepo(name: string): string {
  const folder = path.dirname(write(`${name}/a.txt`, "old\n"));
  write(`${name}/b.txt`, "old\n");
  git(folder, "init");
  git(folder, "add", ".");
  git(folder, "commit", "--message", "first");
  return folder;
}

/**
 * Commit all changes and return the id of the commit
 */
function commit(repo: string): string {
  git(repo, "add", ".");
  git(repo, "commit", "--message", "next");
  return git(repo, "rev-parse", "HEAD").trim();
}

function openFolders(...folders: string[]) {
  mock.workspace.workspaceFolders = folders.map((folder, index) =>
    ({ uri: mock.Uri.file(folder), name: path.basename(folder), index })
  );
}

/**
 * File in the Source Control view. The Git extension adds its group: 0 conflict, 1 staged, 2 changed, 3 untracked.
 */
function createItem(file: string, resourceGroupType?: number) {
  return { resourceUri: mock.Uri.file(file), resourceGroupType };
}

/**
 * Group in the Source Control view. Its files have no group type, because the id must be enough.
 */
function createGroup(id: string, ...files: string[]) {
  return { id, resourceStates: files.map(file => createItem(file)) };
}

/**
 * One side of a diff editor. The Git extension writes "~" for the index, or "" if the other side is HEAD.
 */
function createSide(file: string, ref: string) {
  return mock.createUri("git", file, JSON.stringify({ path: file, ref }));
}

/**
 * Show one tab per editor group, the first one is active. An editor with several files has "textDiffs", which leaves
 * out new and deleted files.
 */
function openEditors(...inputs: unknown[]) {
  const groups = inputs.map(input => ({ activeTab: { label: "Commit (5 files)", input } as vscode.Tab }));
  Object.assign(mock.window.tabGroups, { activeTabGroup: groups[0], all: groups });
}

/**
 * Run a command, check its message and the preview, and return the copied lines
 */
async function copy(command: string, args: unknown[], message: string): Promise<string[]> {
  mock.messages.length = 0;
  await mock.commands.executeCommand(command, ...args);
  assert.deepEqual(mock.messages, [message]);
  const text = await mock.env.clipboard.readText();
  assert.equal(mock.window.activeTextEditor?.document.getText(), text);
  return text.split("\n");
}

/**
 * Copy the diff of the given items or, without items, of the whole workspace. The status in Git must stay the same.
 */
async function copyDiff(...items: unknown[]): Promise<string[]> {
  const getStatus = () => mock.workspace.workspaceFolders.map(({ uri }) => git(uri.fsPath, "status", "--short"));
  const status = getStatus();
  const lines = await copyLines("extension.copyDiffToLLM", items);
  assert.deepEqual(getStatus(), status);
  return lines;
}

/**
 * Copy entries of the Timeline view, the first one is clicked. The file or folder that the view shows is given relative
 * to the temporary folder, undefined for the whole workspace.
 */
async function copyTimeline(shown: string | undefined, ...items: TimelineItem[]): Promise<string[]> {
  const uri = shown === undefined ? undefined : mock.Uri.file(path.join(temp, shown));
  const selected = items.length > 1 ? items : undefined;
  return copyLines("extension.copyTimelineDiffToLLM", [items[0], uri, "git-history", selected]);
}

/**
 * Copy a commit, branch or stash with the texts typed in the selection lists. The repository is that of the menu in the
 * Source Control view, undefined for the Command Palette.
 */
async function copyRevision(answers: string[], repository?: string): Promise<string[]> {
  mock.lists.length = 0;
  mock.answers.splice(0, Infinity, ...answers);
  const args = repository === undefined ? [] : [{ rootUri: mock.Uri.file(repository) }];
  const lines = await copyLines("extension.copyRevisionDiffToLLM", args);
  assert.equal(mock.lists.length, answers.length);
  return lines;
}

/**
 * Do the same from the Command Palette when nothing gets copied, and return the messages
 */
async function copyNoRevision(...answers: (string | undefined)[]): Promise<string[]> {
  mock.lists.length = 0;
  mock.messages.length = 0;
  mock.answers.splice(0, Infinity, ...answers);
  await mock.env.clipboard.writeText("before");
  await mock.commands.executeCommand("extension.copyRevisionDiffToLLM");
  assert.equal(mock.lists.length, answers.length);
  assert.equal(await mock.env.clipboard.readText(), "before");
  return [...mock.messages];
}

/**
 * Copied lines of a diff. The "index" line is left out: its hashes depend on the Git version.
 */
async function copyLines(command: string, args: unknown[]): Promise<string[]> {
  const lines = await copy(command, args, "Git diff copied to clipboard.");
  return lines.filter(line => !line.startsWith("index "));
}

/**
 * Diff of a changed file with a single line
 */
function createDiff(file: string, from: string, to: string): string[] {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    `-${from}`,
    `+${to}`,
  ];
}

/**
 * Diff of a new file with the line "new"
 */
function createNewDiff(file: string): string[] {
  return [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    "@@ -0,0 +1 @@",
    "+new",
  ];
}

/**
 * Diff of a renamed file without other changes
 */
function createRenameDiff(from: string, to: string): string[] {
  return [`diff --git a/${from} b/${to}`, "similarity index 100%", `rename from ${from}`, `rename to ${to}`];
}

const changedDiff = createDiff("a.txt", "old", "new");

/**
 * Copied lines for an output of Git
 */
function createBlock(diff: string): string[] {
  return ["```diff", ...diff.split("\n").filter(line => !line.startsWith("index ")).slice(0, -1), "```"];
}

test("copies a folder", async () => {
  const folder = path.dirname(write("folder/a.ts", "const a = 1;\n"));
  write("folder/docs/b.md", "# B\n");
  // Left out by default settings
  write("folder/image.png", "");
  write("folder/node_modules/c/index.js", "");

  const uri = mock.Uri.file(folder);
  const message = "Copied 2 files to the clipboard. 1 skipped: extension not configured or not readable.";
  assert.deepEqual(await copy("extension.copyToLLM", [uri, [uri]], message), [
    "folder/a.ts:",
    "```",
    "const a = 1;",
    "```",
    "",
    "folder/docs/b.md:",
    "```",
    "# B",
    "```",
    "",
    "",
  ]);
});

test("copies a selection", async () => {
  const uri = mock.Uri.file(path.join(temp, "a.ts"));
  const document = mock.createDocument(uri, "typescript", "one();\ntwo();\nthree();\nfour();\n");
  // Lines 2 and 3 with line ends
  const selection = {
    isEmpty: false,
    isSingleLine: false,
    start: { line: 1, character: 0 },
    end: { line: 3, character: 0 },
  };
  mock.window.activeTextEditor = { document, selections: [selection] } as unknown as vscode.TextEditor;

  assert.deepEqual(await copy("extension.copySelectionToLLM", [], "Selection copied to clipboard"), [
    "a.ts:2-3",
    "```typescript",
    "two();",
    "three();",
    "```",
  ]);
});

test("copies the diff of a changed file", async () => {
  openFolders(createRepo("repo"));
  const file = write("repo/a.txt", "new\n");
  // Not selected
  write("repo/b.txt", "new\n");

  assert.deepEqual(await copyDiff(createItem(file)), ["```diff", ...changedDiff, "```"]);
});

test("copies staged and unstaged changes of a file separately", async () => {
  const repo = createRepo("both");
  openFolders(repo);
  const file = write("both/a.txt", "staged\n");
  git(repo, "add", ".");
  write("both/a.txt", "unstaged\n");

  const staged = createDiff("a.txt", "old", "staged");
  const unstaged = createDiff("a.txt", "staged", "unstaged");
  assert.deepEqual(await copyDiff(createItem(file, 1)), ["```diff", ...staged, "```"]);
  assert.deepEqual(await copyDiff(createItem(file, 2)), ["```diff", ...unstaged, "```"]);
  // Without group type
  const together = createDiff("a.txt", "old", "unstaged");
  assert.deepEqual(await copyDiff(createItem(file)), ["```diff", ...together, "```"]);

  // Whole groups
  assert.deepEqual(await copyDiff(createGroup("workingTree", file), createGroup("index", file)), [
    "```diff",
    "# Staged changes",
    ...staged,
    "",
    "# Unstaged changes",
    ...unstaged,
    "```",
  ]);
});

test("copies untracked files", async () => {
  const repo = createRepo("untracked");
  openFolders(repo);
  const changed = write("untracked/a.txt", "new\n");
  const file = write("untracked/c.txt", "new\n");
  // Left out: other repository
  createRepo("untracked/other");

  for (const item of [createItem(file, 3), createGroup("untracked", file)]) {
    assert.deepEqual(await copyDiff(item), ["```diff", ...createNewDiff("c.txt"), "```"]);
  }
  // Default of the Git extension: untracked files in "Changes"
  const expected = ["```diff", ...changedDiff, ...createNewDiff("c.txt"), "```"];
  assert.deepEqual(await copyDiff(createItem(file, 2), createItem(changed, 2)), expected);
  assert.deepEqual(await copyDiff({ rootUri: mock.Uri.file(repo) }), expected);
});

test("copies a conflict as diff to the last commit", async () => {
  const repo = createRepo("conflict");
  openFolders(repo);
  const file = write("conflict/a.txt", "theirs\n");
  git(repo, "stash");
  write("conflict/a.txt", "ours\n");
  git(repo, "commit", "--all", "--message", "second");
  assert.throws(() => git(repo, "stash", "pop"));

  for (const item of [createItem(file, 0), createGroup("merge", file)]) {
    assert.deepEqual(await copyDiff(item), [
      "```diff",
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1,5 @@",
      "+<<<<<<< Updated upstream",
      " ours",
      "+=======",
      "+theirs",
      "+>>>>>>> Stashed changes",
      "```",
    ]);
  }
});

test("copies a renamed file with its old name", async () => {
  const repo = createRepo("renamed");
  openFolders(repo);
  git(repo, "mv", "a.txt", "c.txt");

  const expected = ["```diff", ...createRenameDiff("a.txt", "c.txt"), "```"];
  assert.deepEqual(await copyDiff(createItem(path.join(repo, "c.txt"), 1)), expected);
});

test("copies only the selected file when its name has brackets", async () => {
  const repo = createRepo("brackets");
  openFolders(repo);
  const file = write("brackets/[ab]/c.txt", "new\n");
  write("brackets/a/c.txt", "new\n");
  git(repo, "add", ".");

  assert.deepEqual(await copyDiff(createItem(file, 1)), ["```diff", ...createNewDiff("[ab]/c.txt"), "```"]);
});

test("copies changes before the first commit", async () => {
  const file = write("empty/a.txt", "new\n");
  const repo = path.dirname(file);
  git(repo, "init");
  git(repo, "add", ".");
  openFolders(repo);

  const expected = ["```diff", ...createNewDiff("a.txt"), "```"];
  assert.deepEqual(await copyDiff(createItem(file, 1)), expected);
  assert.deepEqual(await copyDiff(), expected);
});

test("copies nothing when the clicked item is gone", async () => {
  await mock.env.clipboard.writeText("before");
  // File changed while its menu was open, group became empty
  for (const item of [undefined, createGroup("index")]) {
    mock.messages.length = 0;
    await mock.commands.executeCommand("extension.copyDiffToLLM", item);
    assert.deepEqual(mock.messages, ["No changes to diff."]);
  }
  assert.equal(await mock.env.clipboard.readText(), "before");
});

test("copies the diff of a changed file in a submodule", async () => {
  const repo = createRepo("main");
  git(repo, "submodule", "add", createRepo("library"), "libs/sub");
  git(repo, "commit", "--message", "second");
  openFolders(repo);
  const file = write("main/libs/sub/a.txt", "new\n");

  const expected = ["```diff", "# Submodule: libs/sub", ...changedDiff, "```"];
  assert.deepEqual(await copyDiff(createItem(file)), expected);
  // Whole workspace
  assert.deepEqual(await copyDiff(), expected);

  // Diff editor
  const id = commit(path.dirname(file));
  openEditors({ textDiffs: [{ original: createSide(file, `${id}^`), modified: createSide(file, id) }] });
  assert.deepEqual(await copyDiff(), expected);

  // Timeline of the file, the submodule and the workspace
  for (const shown of ["main/libs/sub/a.txt", "main/libs/sub", undefined]) {
    assert.deepEqual(await copyTimeline(shown, { id, timestamp: 1 }), expected);
  }
});

test("copies changes of several repositories in one block", async () => {
  const library = createRepo("outer");
  git(library, "submodule", "add", createRepo("inner"), "deep");
  git(library, "commit", "--message", "second");
  const repo = createRepo("first");
  git(repo, "submodule", "add", library, "libs/sub");
  git(repo, "submodule", "update", "--init", "--recursive");
  git(repo, "commit", "--message", "second");
  const second = createRepo("second");
  openFolders(repo, second);

  const files = ["first/libs/sub/deep/a.txt", "second/a.txt", "first/a.txt"].map(name => write(name, "new\n"));
  const expected = [
    "```diff",
    ...changedDiff,
    "",
    "",
    "# Submodule: first/libs/sub/deep",
    ...changedDiff,
    "",
    "",
    "# Repository: second",
    ...changedDiff,
    "```",
  ];
  assert.deepEqual(await copyDiff(...files.map(file => createItem(file, 2))), expected);
  // Submodule selected with its parent: only once
  const folders = [path.dirname(files[0]), repo, second];
  assert.deepEqual(await copyDiff(...folders.map(folder => ({ rootUri: mock.Uri.file(folder) }))), expected);
  assert.deepEqual(await copyDiff(), expected);
});

test("copies a commit from a diff editor", async () => {
  const repo = createRepo("commit");
  openFolders(repo);
  const [changed, deleted, oldName, newName, added] =
    ["a", "b", "c", "d", "e"].map(name => path.join(repo, `${name}.txt`));
  write("commit/c.txt", "renamed\n");
  const first = git(repo, "rev-parse", "HEAD").trim();
  const parent = commit(repo);
  write("commit/a.txt", "new\n");
  fs.unlinkSync(deleted);
  fs.renameSync(oldName, newName);
  const mixed = commit(repo);
  write("commit/e.txt", "new\n");
  const last = commit(repo);
  // Not in any commit
  write("commit/a.txt", "newer\n");
  write("commit/f.txt", "new\n");
  const show = (id: string, ...files: string[]) => createBlock(git(repo, "show", "--format=", id, "--", ...files));

  const createItemUri = (historyItemId: string, historyItemParentId?: string) =>
    mock.createUri("scm-history-item", repo, JSON.stringify({ historyItemId, historyItemParentId }));
  // Git extension: native path, no slash in front
  const createRangeUri = (from: string, to: string) => ({ scheme: "git-ref-compare", path: `${repo}/${from}..${to}` });
  const createPairs = (from: string, to: string) => ({
    textDiffs: [
      { original: createSide(changed, from), modified: createSide(changed, to) },
      { original: createSide(oldName, from), modified: createSide(newName, to) },
    ],
  });

  // Key or Command Palette, then the "..." menu
  openEditors(createPairs(parent, mixed));
  assert.deepEqual(await copyDiff(), show(mixed));
  // Opened by another extension: no versions in the URI
  const plainUri = mock.createUri("multi-diff-editor", "1");
  for (const uri of [createItemUri(mixed, parent), createRangeUri(parent, mixed), plainUri]) {
    assert.deepEqual(await copyDiff(uri, { groupId: 0 }), show(mixed));
  }

  // One file: changed, deleted, renamed (both sides)
  const names = [oldName, newName];
  assert.deepEqual(await copyDiff(createSide(changed, mixed)), show(mixed, changed));
  assert.deepEqual(await copyDiff(createSide(deleted, parent)), show(mixed, deleted));
  assert.deepEqual(await copyDiff(createSide(oldName, parent)), show(mixed, ...names));
  assert.deepEqual(await copyDiff(createSide(newName, mixed)), show(mixed, ...names));
  // Source Control view while the editor is active
  const item = createItem(changed, 2);
  assert.deepEqual(await copyDiff(item), ["```diff", ...createDiff("a.txt", "new", "newer"), "```"]);

  // Two branches: neither is the parent of the other
  openEditors(createPairs(last, first));
  assert.deepEqual(await copyDiff(), createBlock(git(repo, "diff", last, first)));
  // New file: not in textDiffs
  openEditors(createPairs(parent, last));
  assert.deepEqual(await copyDiff(createSide(added, last)), show(last));

  // Only new files: no pairs
  openEditors({ textDiffs: [] });
  assert.deepEqual(await copyDiff(createItemUri(last, mixed), { groupId: 0 }), show(last));
  assert.deepEqual(await copyDiff(createItemUri(first), { groupId: 0 }), show(first));
  assert.deepEqual(await copyDiff(createRangeUri(EMPTY_TREE, first), { groupId: 0 }), show(first));
  // VS Code 1.91
  const commitUri = mock.createUri("git-commit", repo, JSON.stringify({ path: repo, ref: last }));
  assert.deepEqual(await copyDiff(commitUri, { groupId: 0 }), show(last));

  // "..." menu of an inactive group
  openEditors({ original: createSide(changed, first), modified: createSide(changed, last) }, createPairs(parent, mixed));
  assert.deepEqual(await copyDiff(createItemUri(mixed, parent), { groupId: 1 }), show(mixed));
});

test("copies a stash from a diff editor", async () => {
  const repo = createRepo("stash");
  openFolders(repo);
  const changed = write("stash/a.txt", "new\n");
  const added = write("stash/c.txt", "new\n");
  git(repo, "stash", "--include-untracked");
  const [stash, untracked] = git(repo, "rev-parse", "stash@{0}", "stash@{0}^3").split("\n");
  const expected = ["```diff", ...changedDiff, ...createNewDiff("c.txt"), "```"];

  openEditors({ textDiffs: [{ original: createSide(changed, `${stash}^`), modified: createSide(changed, stash) }] });
  assert.deepEqual(await copyDiff(), expected);
  // Untracked files: in a commit of their own
  assert.deepEqual(await copyDiff(createSide(added, untracked)), ["```diff", ...createNewDiff("c.txt"), "```"]);

  // No pairs, as for a stash with only new files
  openEditors({ textDiffs: [] });
  const uri = mock.createUri("git-stash", repo, JSON.stringify({ path: repo, ref: stash }));
  assert.deepEqual(await copyDiff(uri, { groupId: 0 }), expected);
});

test("copies a group from a diff editor", async () => {
  const repo = createRepo("groups");
  openFolders(repo);
  const file = write("groups/a.txt", "staged\n");
  git(repo, "add", ".");
  write("groups/a.txt", "unstaged\n");
  write("groups/c.txt", "new\n");
  const staged = ["```diff", ...createDiff("a.txt", "old", "staged"), "```"];
  const unstaged = ["```diff", ...createDiff("a.txt", "staged", "unstaged"), ...createNewDiff("c.txt"), "```"];

  openEditors({ textDiffs: [{ original: createSide(file, "HEAD"), modified: createSide(file, "") }] });
  assert.deepEqual(await copyDiff(), staged);
  openEditors({ textDiffs: [{ original: createSide(file, "~"), modified: mock.Uri.file(file) }] });
  assert.deepEqual(await copyDiff(), unstaged);
  // Any other version
  openEditors({ textDiffs: [{ original: createSide(file, "HEAD"), modified: mock.Uri.file(file) }] });
  const together = [...createDiff("a.txt", "old", "unstaged"), ...createNewDiff("c.txt")];
  assert.deepEqual(await copyDiff(), ["```diff", ...together, "```"]);

  // No pairs, as for a group with only new or deleted files
  openEditors({ textDiffs: [] });
  for (const [groupId, expected] of [["index", staged], ["workingTree", unstaged]] as const) {
    const query = JSON.stringify({ repositoryUri: pathToFileURL(repo).href, groupId });
    assert.deepEqual(await copyDiff(mock.createUri("scm-multi-diff-source", "", query), { groupId: 0 }), expected);
  }
});

test("copies the texts in a diff editor with one file", async () => {
  const repo = createRepo("single");
  openFolders(repo);
  // core.autocrlf=true: CRLF only in the working tree
  const file = write("single/a.txt", "old\r\nnew\r\n");
  const [original, modified] = [createSide(file, "HEAD"), mock.Uri.file(file)];
  openEditors({ original, modified });

  const expected = [
    "```diff",
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -1 +1,2 @@",
    " old",
    "+new",
    "```",
  ];
  // Key or Command Palette, context menu on either side, "..." menu
  for (const args of [[], [original], [modified], [modified, { groupId: 0 }]]) {
    assert.deepEqual(await copyDiff(...args), expected);
  }

  // Inactive group
  openEditors({ textDiffs: [] }, { original, modified });
  assert.deepEqual(await copyDiff(modified, { groupId: 1 }), expected);

  // First version in the timeline
  openEditors({ original: createSide(file, EMPTY_TREE), modified: original });
  assert.deepEqual(await copyDiff(), createBlock(git(repo, "show", "--format=", "HEAD", "--", "a.txt")));

  // No repository
  const other = mock.Uri.file(write("no-repository/a.txt", "new\n"));
  openEditors({ original: mock.Uri.file(write("no-repository/old/a.txt", "old\n")), modified: other });
  assert.deepEqual(await copyDiff(), ["```diff", ...changedDiff, "```"]);
});

test("copies the texts in a diff editor of another extension", async () => {
  const repo = createRepo("review");
  createRepo("library-review");
  openFolders(repo);
  // GitHub Pull Requests: empty text for a missing side, ".git" after the file name
  const createReview = (name: string, side: string, text: string) =>
    mock.createUri("review", path.join(repo, `${name}.git`), JSON.stringify({ side, text }));
  const createPair = (oldName: string, oldText: string, newName: string, newText: string) =>
    ({ original: createReview(oldName, "base", oldText), modified: createReview(newName, "head", newText) });
  const added = createPair("docs/c.txt", "", "docs/c.txt", "new\n");
  const pairs = [
    createPair("a.txt", "old\n", "a.txt", "new\n"),
    createPair("b.txt", "old\n", "b.txt", ""),
    added,
    createPair("d.txt", "same\n", "e.txt", "same\n"),
    createPair("../library-review/a.txt", "old\n", "../library-review/a.txt", "new\n"),
  ];
  openEditors({ textDiffs: pairs });

  const lines = [
    ...changedDiff,
    "diff --git a/b.txt b/b.txt",
    "deleted file mode 100644",
    "--- a/b.txt",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-old",
    ...createNewDiff("docs/c.txt"),
    ...createRenameDiff("d.txt", "e.txt"),
    "",
    "",
    "# Repository: library-review",
    ...changedDiff,
  ];
  assert.deepEqual(await copyDiff(), ["```diff", ...lines, "```"]);
  assert.deepEqual(await copyDiff(added.modified), ["```diff", ...createNewDiff("docs/c.txt"), "```"]);

  // Title: 5 files
  openEditors({ textDiffs: pairs.slice(0, 1) });
  const reason = "VS Code does not tell extensions about new and deleted files in this editor.";
  await copy("extension.copyDiffToLLM", [], `Copied 1 of 5 files. ${reason}`);
  // Not readable
  const gone = mock.Uri.file(path.join(repo, "f.png"));
  openEditors({ textDiffs: [...pairs.slice(0, 4), { original: gone, modified: gone }] });
  await copy("extension.copyDiffToLLM", [], "Copied 4 of 5 files. VS Code cannot open f.png as text.");
});

test("copies nothing when the versions in a diff editor are unknown", async () => {
  openEditors({ textDiffs: [] });
  await mock.env.clipboard.writeText("before");
  // Name in VS Code 1.91, can mean another stash by now
  const stashUri = mock.createUri("git-stash", temp, JSON.stringify({ path: temp, ref: "stash@{0}" }));
  for (const args of [[], [stashUri, { groupId: 0 }]]) {
    mock.messages.length = 0;
    await mock.commands.executeCommand("extension.copyDiffToLLM", ...args);
    assert.deepEqual(mock.messages, [
      'VS Code does not say which versions this editor shows. Start the command from the "..." menu of the editor.',
    ]);
  }
  assert.equal(await mock.env.clipboard.readText(), "before");
});

test("copies the timeline of a renamed file under its names at that time", async () => {
  const repo = createRepo("history");
  openFolders(repo);
  const copyEntry = (file: string, id: string) => copyTimeline(`history/${file}`, { id, timestamp: 1 });
  const first = git(repo, "rev-parse", "HEAD").trim();
  write("history/a.txt", "new\n");
  // Other file: never copied
  write("history/b.txt", "other\n");
  const changed = commit(repo);
  git(repo, "mv", "a.txt", "c.txt");
  const renamed = commit(repo);
  write("history/c.txt", "newer\n");
  const last = commit(repo);

  const expected = new Map([
    [first, createBlock(git(repo, "show", "--format=", first, "--", "a.txt"))],
    [changed, ["```diff", ...changedDiff, "```"]],
    [renamed, ["```diff", ...createRenameDiff("a.txt", "c.txt"), "```"]],
    [last, ["```diff", ...createDiff("c.txt", "new", "newer"), "```"]],
  ]);
  for (const [id, lines] of expected) {
    assert.deepEqual(await copyEntry("c.txt", id), lines);
  }

  // Copied file: its history starts with the other file
  write("history/c.txt", "newest\n");
  write("history/d.txt", "newer\n");
  const copied = commit(repo);
  const added = createBlock(git(repo, "show", "--format=", copied, "--", "d.txt"));
  assert.deepEqual(await copyEntry("d.txt", copied), added);
  assert.deepEqual(await copyEntry("d.txt", changed), expected.get(changed));

  // Staged and uncommitted
  git(repo, "mv", "d.txt", "e.txt");
  write("history/e.txt", "unstaged\n");
  assert.deepEqual(await copyEntry("e.txt", "index"), ["```diff", ...createRenameDiff("d.txt", "e.txt"), "```"]);
  assert.deepEqual(
    await copyEntry("e.txt", "working"),
    ["```diff", ...createDiff("e.txt", "newer", "unstaged"), "```"]
  );

  // Old name in use again: other file
  write("history/a.txt", "other\n");
  write("history/c.txt", "staged\n");
  git(repo, "add", ".");
  const selected = [{ id: "index", timestamp: 2 }, { id: renamed, timestamp: 1 }];
  const both = [...createRenameDiff("a.txt", "c.txt"), ...createDiff("c.txt", "newest", "staged")];
  assert.deepEqual(await copyTimeline("history/c.txt", ...selected), ["```diff", ...both, "```"]);
});

test("copies a merge commit from the timeline", async () => {
  const repo = createRepo("merge");
  openFolders(repo);
  git(repo, "checkout", "-b", "side");
  git(repo, "mv", "a.txt", "c.txt");
  commit(repo);
  git(repo, "checkout", "-");
  write("merge/b.txt", "new\n");
  commit(repo);
  git(repo, "merge", "side");

  // No merge commit in "git log --follow"
  const expected = ["```diff", ...createRenameDiff("a.txt", "c.txt"), "```"];
  const item = { id: git(repo, "rev-parse", "HEAD").trim(), timestamp: 1 };
  for (const shown of ["merge/c.txt", "merge", undefined]) {
    assert.deepEqual(await copyTimeline(shown, item), expected);
  }
});

test("copies several timeline entries, oldest first", async () => {
  // Rebase: many commits in one second
  const date = "2026-01-01T00:00:00Z";
  process.env.GIT_COMMITTER_DATE = date;
  const repo = createRepo("order");
  openFolders(repo);
  const file = write("order/docs/c.txt", "new\n");
  const items = [commit(repo)];
  for (const text of ["2", "3"]) {
    fs.writeFileSync(file, `${text}\n`);
    items.push(commit(repo));
  }
  delete process.env.GIT_COMMITTER_DATE;
  const [first, second, third] = items.map(id => ({ id, timestamp: Date.parse(date) }));
  const diffs = [createNewDiff("docs/c.txt"), createDiff("docs/c.txt", "new", "2"), createDiff("docs/c.txt", "2", "3")];

  // Order of the clicks, not of the view
  for (const shown of ["order/docs/c.txt", "order/docs", "order", undefined]) {
    for (const selected of [[first, third, second], [third, second, first]]) {
      assert.deepEqual(await copyTimeline(shown, ...selected), ["```diff", ...diffs.flat(), "```"]);
    }
  }
  // Later timestamp: last, although first in the history
  const late = { ...first, timestamp: first.timestamp + 1 };
  const byTime = [diffs[1], diffs[2], diffs[0]];
  assert.deepEqual(await copyTimeline("order", late, third, second), ["```diff", ...byTime.flat(), "```"]);

  write("order/docs/c.txt", "4\n");
  git(repo, "add", ".");
  write("order/docs/c.txt", "5\n");
  const now = Date.now();
  const selected = [{ id: "working", timestamp: now }, third, { id: "index", timestamp: now }];
  const latest = [diffs[2], createDiff("docs/c.txt", "3", "4"), createDiff("docs/c.txt", "4", "5")];
  assert.deepEqual(await copyTimeline("order/docs/c.txt", ...selected), ["```diff", ...latest.flat(), "```"]);
});

test("copies timeline entries of repositories below the workspace folder", async () => {
  const repos = ["one", "two"].map(name => createRepo(`projects/${name}`));
  openFolders(path.join(temp, "projects"));
  mock.repositories.push(...repos.map(repo => ({ rootUri: mock.Uri.file(repo) })));
  // Same change in the same second: same commit id
  write("projects/one/a.txt", "new\n");
  write("projects/two/b.txt", "new\n");
  const [first, second] = repos.map((repo, index) => ({ id: commit(repo), timestamp: index }));

  assert.deepEqual(await copyTimeline(undefined, second, first), [
    "```diff",
    "# Repository: one",
    ...changedDiff,
    "",
    "",
    "# Repository: two",
    ...createDiff("b.txt", "old", "new"),
    "```",
  ]);
  mock.repositories.length = 0;
});

test("copies only the changes of a chosen branch", async () => {
  const repo = createRepo("branches");
  openFolders(repo);
  git(repo, "branch", "--move", "main");
  git(repo, "checkout", "-b", "feature");
  write("branches/a.txt", "new\n");
  commit(repo);
  // Remote can send such tag: "git diff" writes that file
  git(repo, "update-ref", "refs/tags/--output=c.txt", "HEAD");
  git(repo, "checkout", "main");
  write("branches/b.txt", "new\n");
  commit(repo);

  const expected = ["```diff", ...changedDiff, "```"];
  assert.deepEqual(await copyRevision(["What another branch changed", "feature"]), expected);
  assert.ok(!mock.lists[1].includes("--output=c.txt"));
  assert.deepEqual(
    await copyRevision(["What the current branch changed", "feature"]),
    ["```diff", ...createDiff("b.txt", "old", "new"), "```"]
  );
  assert.deepEqual(await copyNoRevision("What another branch changed", "main"), ["No changes to diff."]);

  // No common commit
  git(repo, "checkout", "--orphan", "other");
  commit(repo);
  const [message] = await copyNoRevision("What another branch changed", "feature");
  assert.match(message, /^Git diff failed: .*HEAD\.\.\.feature/);
});

test("copies a chosen commit", async () => {
  const repo = createRepo("commits");
  openFolders(repo);
  const first = git(repo, "rev-parse", "HEAD").trim();
  git(repo, "checkout", "-b", "side");
  write("commits/a.txt", "new\n");
  commit(repo);
  git(repo, "checkout", "-");
  write("commits/b.txt", "new\n");
  commit(repo);
  git(repo, "merge", "--message", "merged", "side");

  // Found by description
  assert.deepEqual(
    await copyRevision(["Commit", `${first.slice(0, 7)}, Test, `]),
    createBlock(git(repo, "show", "--format=", first))
  );
  assert.deepEqual(await copyRevision(["Commit", "merged"]), ["```diff", ...changedDiff, "```"]);
});

test("copies a chosen stash", async () => {
  const repo = createRepo("stashes");
  openFolders(repo);
  write("stashes/b.txt", "new\n");
  git(repo, "stash", "push", "--message", "older");
  write("stashes/a.txt", "new\n");
  write("stashes/c.txt", "new\n");
  git(repo, "stash", "--include-untracked");

  const expected = ["```diff", ...changedDiff, ...createNewDiff("c.txt"), "```"];
  assert.deepEqual(await copyRevision(["Stash", "stash@{0}"]), expected);
  assert.match(mock.lists[1][1], /^On .+: older$/);
});

test("copies a commit of a chosen repository", async () => {
  const library = createRepo("chosen-library");
  const repo = createRepo("chosen");
  const submodule = path.join(repo, "libs/sub");
  // Not initialized: not in list
  git(repo, "submodule", "add", library, "libs/other");
  git(repo, "submodule", "deinit", "--force", "libs/other");
  openFolders(repo);
  // One repository: no list
  assert.deepEqual(await copyRevision(["Commit", "first"]), createBlock(git(repo, "show", "--format=", "HEAD")));

  git(repo, "submodule", "add", library, "libs/sub");
  git(repo, "commit", "--message", "second");
  write("chosen/libs/sub/a.txt", "new\n");
  commit(submodule);
  const expected = ["```diff", "# Submodule: libs/sub", ...changedDiff, "```"];
  assert.deepEqual(await copyRevision(["libs/sub", "Commit", "next"]), expected);
  assert.deepEqual(mock.lists[0], ["chosen", "libs/sub"]);
  // Menu in Source Control view
  assert.deepEqual(await copyRevision(["Commit", "next"], submodule), expected);

  // Folder below root, second folder
  const second = createRepo("chosen-second");
  write("chosen-second/a.txt", "new\n");
  commit(second);
  openFolders(path.join(repo, "libs"), second);
  assert.deepEqual(
    await copyRevision(["chosen-second", "Commit", "next"]),
    ["```diff", "# Repository: chosen-second", ...changedDiff, "```"]
  );
  assert.deepEqual(mock.lists[0], ["chosen", "libs/sub", "chosen-second"]);

  // Submodule without entry in .gitmodules: Git stops there
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(library, "rev-parse", "HEAD").trim()},broken`);
  openFolders(repo);
  mock.answers.push("Commit", "first");
  mock.messages.length = 0;
  await mock.commands.executeCommand("extension.copyRevisionDiffToLLM");
  assert.match(mock.messages[0], /^Submodules can be missing, because Git failed in .+'broken'/);
  assert.deepEqual(mock.messages.slice(1), ["Git diff copied to clipboard."]);
});

test("copies nothing without a choice", async () => {
  const empty = path.dirname(write("no-commit/a.txt", "new\n"));
  git(empty, "init");
  const plain = path.dirname(write("plain/a.txt", "new\n"));
  openFolders(empty, plain, createRepo("choice"));

  for (const answers of [[undefined], ["choice", undefined], ["choice", "Commit", undefined]]) {
    assert.deepEqual(await copyNoRevision(...answers), []);
  }
  const [, kinds] = mock.lists;
  for (const kind of kinds) {
    assert.deepEqual(await copyNoRevision("no-commit", kind), ["Nothing to choose from."]);
  }

  openFolders(plain);
  const [message] = await copyNoRevision();
  assert.match(message, /^Git diff failed: .+plain: /);
  openFolders();
  assert.deepEqual(await copyNoRevision(), ["No open workspace - nothing to diff."]);
});

test("copies nothing when VS Code does not pass the timeline entry", async () => {
  await mock.env.clipboard.writeText("before");
  mock.messages.length = 0;
  await mock.commands.executeCommand("extension.copyTimelineDiffToLLM", undefined, mock.Uri.file(temp), "git-history");
  assert.deepEqual(mock.messages, [
    "Copying from the Timeline needs VS Code 1.143 or newer. Open the entry and copy from the diff editor instead.",
  ]);
  assert.equal(await mock.env.clipboard.readText(), "before");
});
