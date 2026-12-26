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
  mock.window.tabGroups = { activeTabGroup: groups[0], all: groups };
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
 * The "index" line is left out: its hashes depend on the Git version.
 */
async function copyDiff(...items: unknown[]): Promise<string[]> {
  const getStatus = () => mock.workspace.workspaceFolders.map(({ uri }) => git(uri.fsPath, "status", "--short"));
  const status = getStatus();
  const lines = await copy("extension.copyDiffToLLM", items, "Git diff copied to clipboard.");
  assert.deepEqual(getStatus(), status);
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

  assert.deepEqual(await copyDiff(createItem(path.join(repo, "c.txt"), 1)), [
    "```diff",
    "diff --git a/a.txt b/c.txt",
    "similarity index 100%",
    "rename from a.txt",
    "rename to c.txt",
    "```",
  ]);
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
    "diff --git a/d.txt b/e.txt",
    "similarity index 100%",
    "rename from d.txt",
    "rename to e.txt",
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
