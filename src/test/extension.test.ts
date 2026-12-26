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

function openFolder(folder: string) {
  mock.workspace.workspaceFolders = [{ uri: mock.Uri.file(folder), name: path.basename(folder), index: 0 }];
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
 * Copy the diff of the given files or, without files, of the whole workspace.
 * The "index" line is left out: its hashes depend on the Git version.
 */
async function copyDiff(...files: string[]): Promise<string[]> {
  const args = files.map(file => ({ resourceUri: mock.Uri.file(file) }));
  const lines = await copy("extension.copyDiffToLLM", args, "Git diff copied to clipboard.");
  return lines.filter(line => !line.startsWith("index "));
}

const changedDiff = [
  "diff --git a/a.txt b/a.txt",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1 +1 @@",
  "-old",
  "+new",
];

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
  openFolder(createRepo("repo"));
  const file = write("repo/a.txt", "new\n");
  // Not selected
  write("repo/b.txt", "new\n");

  assert.deepEqual(await copyDiff(file), ["```diff", ...changedDiff, "```"]);
});

test("copies the diff of a changed file in a submodule", async () => {
  const repo = createRepo("main");
  git(repo, "submodule", "add", createRepo("library"), "libs/sub");
  git(repo, "commit", "--message", "second");
  openFolder(repo);
  const file = write("main/libs/sub/a.txt", "new\n");

  const expected = ["```diff", "# Submodule: libs/sub", ...changedDiff, "```"];
  assert.deepEqual(await copyDiff(file), expected);
  // Whole workspace
  assert.deepEqual(await copyDiff(), expected);
});
