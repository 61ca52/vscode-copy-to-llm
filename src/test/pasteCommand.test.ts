/**
 * Runs "Paste from LLM" on files in a temporary folder. The tests answer all questions of the command.
 */
import { strict as assert } from "assert";
import * as fs from "fs";
import { after, beforeEach, test } from "node:test";
import * as os from "os";
import * as path from "path";
import type * as vscode from "vscode";
// Before extension: replaces its "vscode" module
import * as mock from "./mock";
import { activate } from "../extension";

// Real path: temporary folder is a link on macOS
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "copy-to-llm-")));
after(() => fs.rmSync(temp, { recursive: true, maxRetries: 3 }));

// No Git: faster, workspace folder is enough to find files
process.env.PATH = "";
// Bug with relative path: would write into this repository
process.chdir(os.tmpdir());

activate({ subscriptions: [] } as unknown as vscode.ExtensionContext);

const defaults = { ...mock.settings, "files.eol": { default: "\n" }, "files.refactoring.autoSave": undefined };

beforeEach(() => {
  fs.rmSync(path.join(temp, "project"), { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(path.join(temp, "project"));
  mock.workspace.workspaceFolders = [{ uri: toUri(""), name: "project", index: 0 }];
  mock.workspace.textDocuments = [];
  mock.tabs.length = 0;
  mock.window.activeTextEditor = undefined;
  Object.assign(mock.settings, defaults);
});

/**
 * File in the workspace folder "project"
 */
function toUri(name: string): vscode.Uri {
  return mock.Uri.file(path.join(temp, "project", name));
}

/**
 * Write a file, which has the text "old" by default
 */
function write(name: string, text = "old\n"): void {
  const file = toUri(name).fsPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/**
 * Text of all files by their names
 */
function readFiles(): Record<string, string> {
  const names = fs.readdirSync(toUri("").fsPath, { recursive: true }).map(name => name.toString());
  return Object.fromEntries(names
    .filter(name => fs.statSync(toUri(name).fsPath).isFile())
    .map(name => [name.split(path.sep).join("/"), fs.readFileSync(toUri(name).fsPath, "utf8")])
  );
}

function activateEditor(uri: vscode.Uri): void {
  mock.window.activeTextEditor = { document: mock.createDocument(uri, "plaintext", "") } as unknown as vscode.TextEditor;
}

function diff(...lines: string[]): string {
  return ["```diff", ...lines, "```", ""].join("\n");
}

function change(name: string): string {
  return diff(`--- a/${name}`, `+++ b/${name}`, "@@ -1 +1 @@", "-old", "+new");
}

function create(name: string): string {
  return diff("--- /dev/null", `+++ b/${name}`, "@@ -0,0 +1 @@", "+new");
}

function remove(name: string): string {
  return diff(`--- a/${name}`, "+++ /dev/null", "@@ -1 +0,0 @@", "-old");
}

function rename(from: string, to: string): string {
  return diff(
    `diff --git a/${from} b/${to}`,
    `rename from ${from}`,
    `rename to ${to}`,
    `--- a/${from}`,
    `+++ b/${to}`,
    "@@ -1 +1 @@",
    "-old",
    "+new"
  );
}

function block(label: string, text = "new\n"): string {
  return `${label}:\n\`\`\`\n${text}\`\`\`\n`;
}

/**
 * Run the command with the answers to all its questions and return its messages. It must close its own preview only.
 */
async function paste(text: string, answers: typeof mock.answers, ...args: unknown[]): Promise<string[]> {
  for (const list of [mock.messages, mock.lists, mock.questions, mock.previews]) {
    list.length = 0;
  }
  mock.answers.splice(0, Infinity, ...answers);
  const tabs = [...mock.tabs];
  await mock.env.clipboard.writeText(text);
  await mock.commands.executeCommand("extension.pasteFromLLM", ...args);
  assert.deepEqual(mock.answers, []);
  assert.deepEqual(mock.tabs, tabs);
  return [...mock.messages];
}

const ONE_CHANGED = ["Pasted: 1 changed, 0 new, 0 deleted."];

test("warns about a text without a diff or file", async () => {
  for (const text of ["", "Text\n\n```ts\ncode();\n```\n"]) {
    assert.deepEqual(await paste(text, []), ["The clipboard contains no diff and no file to paste."]);
  }
});

test("shows all changes before it applies them", async () => {
  ["changed.txt", "deleted.txt", "src/old.txt"].forEach(name => write(name));
  const old = readFiles();
  const text = [
    change("changed.txt"),
    create("added/new.txt"),
    remove("deleted.txt"),
    rename("src/old.txt", "src/new.txt"),
    block("Example"),
  ].join("\n");
  const messages = await paste(text, [() => {
    assert.deepEqual(readFiles(), old);
    return "Apply";
  }]);
  assert.deepEqual(messages, ["Pasted: 2 changed, 1 new, 1 deleted."]);
  assert.deepEqual(readFiles(), { "added/new.txt": "new\n", "changed.txt": "new\n", "src/new.txt": "new\n" });

  assert.deepEqual(mock.lists, [["Apply", "Cancel"]]);
  assert.deepEqual(mock.questions, [{
    ignoreFocusOut: true,
    title: "Paste from LLM: 2 changed, 1 new, 1 deleted",
    placeHolder: "No file found for: Example.",
  }]);
  const [{ title, resources, texts }] = mock.previews;
  assert.equal(title, "Paste from LLM");
  // Path as in file: gives syntax highlighting
  const start = toUri("").path.length + 1;
  assert.deepEqual(resources.map(uris => uris.map(uri => uri && `${uri.scheme}:${uri.path.slice(start)}`)), [
    ["file:changed.txt", "file:changed.txt", "copy-to-llm:changed.txt"],
    ["file:added/new.txt", undefined, "copy-to-llm:added/new.txt"],
    ["file:deleted.txt", "file:deleted.txt", undefined],
    ["file:src/new.txt", "file:src/old.txt", "copy-to-llm:src/new.txt"],
  ]);
  assert.deepEqual(texts, [["old\n", "new\n"], [undefined, "new\n"], ["old\n", undefined], ["old\n", "new\n"]]);
});

test("changes nothing without Apply", async () => {
  write("a.txt");
  // Stay open: file, editor with several changes, terminal
  const others = [
    { label: "Paste from LLM.md", input: {} },
    { label: "Commit", input: { textDiffs: [] } },
    { label: "" },
  ];
  mock.tabs.push(...others as unknown as vscode.Tab[]);
  const queries: unknown[] = [];
  for (const answer of ["Cancel", undefined]) {
    assert.deepEqual(await paste(change("a.txt"), [answer]), []);
    assert.deepEqual(readFiles(), { "a.txt": "old\n" });
    assert.equal(mock.questions[0]?.placeHolder, undefined);
    const [, , modified] = mock.previews[0].resources[0] as vscode.Uri[];
    queries.push(modified.query);
    // Not kept
    await assert.rejects(mock.workspace.openTextDocument(modified), /has no text/);
  }
  // Same URI: VS Code would show old text
  assert.notEqual(queries[0], queries[1]);
});

const wrong = diff("--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-old", "+new", "@@ -5 +5 @@", "-none", "+new");

test("applies nothing if one change does not fit", async () => {
  ["a.txt", "b.txt"].forEach(name => write(name));
  assert.deepEqual(await paste(change("b.txt") + wrong, []), ["a.txt: change 2 of 2 does not fit (not found)."]);
  assert.deepEqual(readFiles(), { "a.txt": "old\n", "b.txt": "old\n" });
  assert.deepEqual(mock.previews, []);
});

test("shows a list of all errors", async () => {
  write("a.txt");
  const text = wrong + change("none.txt") + change("../x.txt");
  const messages = ["a.txt: change 2 of 2 does not fit (not found). Other errors: 2."];
  assert.deepEqual(await paste(text, [undefined]), messages);
  assert.equal(mock.window.activeTextEditor, undefined);

  assert.deepEqual(await paste(text, ["Show all"]), messages);
  const { document } = mock.window.activeTextEditor as unknown as vscode.TextEditor;
  assert.equal(document.uri.scheme, "untitled");
  assert.deepEqual(document.getText().split("\n"), [
    "a.txt: change 2 of 2 does not fit (not found).",
    "none.txt: file not found.",
    "../x.txt: path not allowed.",
  ]);
});

test("says why there is nothing to do", async () => {
  write("a.txt", "new\n");
  const present = ["Nothing to do. The files already contain these changes."];
  assert.deepEqual(await paste(change("a.txt") + block("Example"), []), present);
  assert.deepEqual(await paste(block("Example") + block("Output"), []), ["No file found for: Example, Output."]);
  assert.deepEqual(mock.previews, []);
});

test("asks only once which file a label means", async () => {
  const names = ["one/x.txt", "two/x.txt"];
  names.forEach(name => write(name));
  // Same label twice, each for another file
  const text = block("x.txt", "first\n") + block("x.txt", "second\n");
  assert.deepEqual(await paste(text, [names[1], names[0], "Apply"]), ["Pasted: 2 changed, 0 new, 0 deleted."]);
  assert.deepEqual(mock.lists, [names, names, ["Apply", "Cancel"]]);
  assert.deepEqual(mock.questions[0], { placeHolder: "Choose the file for x.txt" });
  assert.deepEqual(readFiles(), { "one/x.txt": "second\n", "two/x.txt": "first\n" });

  assert.deepEqual(await paste(block("x.txt"), [undefined]), ["x.txt: no file chosen."]);
  assert.deepEqual(mock.previews, []);
});

test("asks again if a second file appears during the question", async () => {
  write("one/x.txt");
  const answers = [() => {
    write("two/x.txt");
    return "Apply";
  }, "two/x.txt"];
  assert.deepEqual(await paste(block("x.txt"), answers), ONE_CHANGED);
  assert.deepEqual(readFiles(), { "one/x.txt": "old\n", "two/x.txt": "new\n" });
});

test("suggests a path for a new file", async () => {
  const check = async (folder: string, answer: string | undefined, created?: string) => {
    const messages = [created ? "Pasted: 0 changed, 1 new, 0 deleted." : "n.txt: no file chosen."];
    assert.deepEqual(await paste(block("n.txt"), created ? [answer, "Apply"] : [answer]), messages);
    assert.deepEqual(mock.questions[0], {
      prompt: "Enter the path of the new file n.txt",
      value: path.join(folder, "n.txt"),
    });
    assert.deepEqual(readFiles(), created ? { [created]: "new\n" } : {});
    if (created) {
      fs.unlinkSync(toUri(created).fsPath);
    }
  };
  const [root, src] = ["", "src"].map(name => toUri(name).fsPath);
  await check(root, path.join(root, "n.txt"), "n.txt");
  // Never saved: no folder
  activateEditor(mock.createUri("untitled", "Untitled-1"));
  await check(root, undefined);
  activateEditor(toUri("src/a.txt"));
  await check(src, path.join(src, "n.txt"), "src/n.txt");
  await check(src, path.join("sub", "m.txt"), "src/sub/m.txt");
  await check(src, "");

  mock.window.activeTextEditor = undefined;
  mock.workspace.workspaceFolders = [];
  await check(os.homedir(), path.join(root, "m.txt"), "m.txt");
});

test("plans again with the files as they are after the question", async () => {
  const results: [during: string, message: string, after: string][] = [
    // Change elsewhere stays
    ["first\nold\n", ONE_CHANGED[0], "first\nnew\n"],
    ["other\n", "a.txt: change 1 of 1 does not fit (not found).", "other\n"],
    ["new\n", "Nothing to do. The files already contain these changes.", "new\n"],
  ];
  for (const [during, message, expected] of results) {
    write("a.txt");
    const answer = () => {
      write("a.txt", during);
      return "Apply";
    };
    assert.deepEqual(await paste(change("a.txt"), [answer]), [message]);
    assert.deepEqual(readFiles(), { "a.txt": expected });
  }
});

/**
 * Text and state of the open document of a file
 */
function readDocument(name: string): [text: string, isDirty: boolean] | undefined {
  const { scheme, fsPath } = toUri(name);
  const document = mock.workspace.textDocuments.find(({ uri }) => uri.scheme === scheme && uri.fsPath === fsPath);
  return document && [document.getText(), document.isDirty];
}

test("saves a single file only without unsaved changes before", async () => {
  write("a.txt");
  assert.deepEqual(await paste(change("a.txt"), ["Apply"]), ONE_CHANGED);
  assert.deepEqual([readFiles(), readDocument("a.txt")], [{ "a.txt": "new\n" }, ["new\n", false]]);

  write("a.txt");
  mock.workspace.textDocuments = [mock.createDocument(toUri("a.txt"), "plaintext", "old\nunsaved\n", true)];
  assert.deepEqual(await paste(change("a.txt"), ["Apply"]), ONE_CHANGED);
  assert.deepEqual([readFiles(), readDocument("a.txt")], [{ "a.txt": "old\n" }, ["new\nunsaved\n", true]]);
});

test("saves files only if VS Code saves refactorings", async () => {
  for (const isSaved of [true, false]) {
    mock.settings["files.refactoring.autoSave"] = { default: isSaved };
    for (const names of [["a.txt"], ["a.txt", "b.txt"]]) {
      names.forEach(name => write(name));
      const messages = [`Pasted: ${names.length} changed, 0 new, 0 deleted.`];
      assert.deepEqual(await paste(names.map(change).join(""), ["Apply"]), messages);
      for (const name of names) {
        assert.deepEqual([readFiles()[name], readDocument(name)], [isSaved ? "new\n" : "old\n", ["new\n", !isSaved]]);
      }
      mock.workspace.textDocuments = [];
    }
  }
});

test("applies a single new, deleted or renamed file", async () => {
  const results: [text: string, counts: string, after: Record<string, string>][] = [
    [create("b.txt"), "0 changed, 1 new, 0 deleted", { "a.txt": "old\n", "b.txt": "new\n" }],
    [remove("a.txt"), "0 changed, 0 new, 1 deleted", {}],
    [rename("a.txt", "b.txt"), "1 changed, 0 new, 0 deleted", { "b.txt": "new\n" }],
  ];
  for (const [text, counts, expected] of results) {
    fs.rmSync(toUri("b.txt").fsPath, { force: true });
    write("a.txt");
    assert.deepEqual(await paste(text, ["Apply"]), [`Pasted: ${counts}.`]);
    assert.deepEqual(readFiles(), expected);
  }
});

test("reports changes that VS Code refuses", async () => {
  write("a.txt");
  // Below a file
  assert.deepEqual(await paste(create("a.txt/b.txt"), ["Apply"]), ["VS Code could not apply the changes."]);
  assert.deepEqual(readFiles(), { "a.txt": "old\n" });
});

test("applies without a question if the user does not want one", async () => {
  mock.settings["copyToLLM.confirmPaste"] = { default: false };
  write("a.txt");
  assert.deepEqual(await paste(change("a.txt"), []), ONE_CHANGED);
  assert.deepEqual(readFiles(), { "a.txt": "new\n" });
  assert.deepEqual(mock.previews, []);
});

test("renames a file if only the case of its name changes", async () => {
  write("name.txt");
  assert.deepEqual(await paste(rename("name.txt", "Name.txt"), ["Apply"]), ONE_CHANGED);
  assert.deepEqual(readFiles(), { "Name.txt": "new\n" });
});

test("renames a file to a name that was open before", async () => {
  write("old.txt");
  write("new.txt", "discarded\n");
  await mock.workspace.openTextDocument(toUri("new.txt"));
  fs.unlinkSync(toUri("new.txt").fsPath);
  assert.deepEqual(await paste(rename("old.txt", "new.txt"), ["Apply"]), ONE_CHANGED);
  assert.deepEqual(readFiles(), { "new.txt": "new\n" });
});

test("pastes where the command was started", async () => {
  write("one/x.txt");
  const [folder, file, other] = ["two", "two/x.txt", "one/x.txt"].map(toUri);
  const starts: [args: unknown[], active?: vscode.Uri][] = [
    [[folder]],
    [[file]],
    [[{ rootUri: folder }]],
    [[folder], other],
    // Key, Command Palette
    [[], file],
    // Empty space in Explorer, several workspace folders
    [[{}], file],
  ];
  for (const [args, active] of starts) {
    write("two/x.txt");
    mock.window.activeTextEditor = undefined;
    if (active) {
      activateEditor(active);
    }
    // No question which file
    assert.deepEqual(await paste(block("x.txt"), ["Apply"], ...args), ONE_CHANGED);
    assert.deepEqual(readFiles(), { "one/x.txt": "old\n", "two/x.txt": "new\n" });
  }
});

test("keeps the preview of a second start open", async () => {
  write("a.txt");
  await mock.env.clipboard.writeText(change("a.txt"));
  [mock.messages, mock.previews].forEach(list => list.length = 0);
  const start = () => mock.commands.executeCommand("extension.pasteFromLLM");
  const running: Promise<unknown>[] = [];
  let close: (answer: undefined) => void;
  mock.answers.push(() => {
    running.push(start());
    return new Promise(resolve => close = resolve);
  }, async () => {
    // VS Code closes first list when second one opens
    close(undefined);
    await running[0];
    assert.equal(mock.tabs.length, 2);
    const [uri, original, modified] = mock.previews[1].resources[0] as vscode.Uri[];
    assert.deepEqual([original, (await mock.workspace.openTextDocument(modified)).getText()], [uri, "new\n"]);
    return "Apply";
  });
  running.unshift(start());
  await running[0];
  await running[1];
  assert.deepEqual(mock.messages, ONE_CHANGED);
  assert.deepEqual(mock.tabs, []);
});
