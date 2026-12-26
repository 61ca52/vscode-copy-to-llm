/**
 * Runs every command on files and Git repositories in a temporary folder
 */
import { strict as assert } from "assert";
import { execFileSync } from "child_process";
import * as fs from "fs";
import { after, test } from "node:test";
import * as os from "os";
import * as path from "path";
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
