/**
 * Plans pastes into files and Git repositories in a temporary folder. No plan may change a file or open one in the
 * folder "outside".
 */
import { strict as assert } from "assert";
import { execFileSync } from "child_process";
import * as fs from "fs";
import { after, before, beforeEach, test } from "node:test";
import * as os from "os";
import * as path from "path";
import type * as vscode from "vscode";
// Before paste: replaces its "vscode" module
import * as mock from "./mock";
import * as gitModule from "../git";
import { Hunk, Op, parse } from "../parse";
import * as paste from "../paste";

// Real path: temporary folder is a link on macOS, Git resolves it
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "copy-to-llm-")));
after(() => fs.rmSync(temp, { recursive: true, maxRetries: 3 }));

// Git hook sets GIT_DIR, GIT_INDEX_FILE: tests would write to its repository
for (const name of git("", "rev-parse", "--local-env-vars").split("\n")) {
  delete process.env[name];
}
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = path.join(temp, "gitconfig");
write("gitconfig", [
  "[user]",
  "name = Test",
  "email = test@example.com",
  "[core]",
  "autocrlf = false",
  // No sample hooks: fewer files to compare
  "[init]",
  `templateDir = ${JSON.stringify(path.join(temp, "none"))}`,
  // Starts in background after a commit: files change during tests
  "[maintenance]",
  "auto = false",
  '[protocol "file"]',
  "allow = always",
].join("\n"));

/**
 * Run Git in a folder given relative to the temporary one
 */
function git(folder: string, ...args: string[]): string {
  // stdio: stderr in error message, not on screen
  return execFileSync("git", args, { cwd: path.join(temp, folder), encoding: "utf8", stdio: "pipe" });
}

/**
 * Write files, given relative to the temporary folder. Each has the text "old" by default.
 */
function write(name: string, text = "old\n"): void {
  const file = path.join(temp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function commit(repo: string): void {
  git(repo, "add", ".");
  git(repo, "commit", "--message", "next");
}

/**
 * Create a repository in which each of the files has the text "old"
 */
function createRepo(repo: string, ...files: string[]): void {
  files.forEach(name => write(`${repo}/${name}`));
  git("", "init", repo);
  commit(repo);
}

function toUri(name: string): vscode.Uri {
  return mock.Uri.file(path.join(temp, name));
}

function getName({ fsPath }: vscode.Uri): string {
  return path.relative(temp, fsPath).split(path.sep).join("/");
}

/**
 * Open workspace folders, given by their names
 */
function openFolders(folders: Record<string, string>): void {
  mock.workspace.workspaceFolders = Object.entries(folders).map(([name, folder], index) =>
    ({ uri: toUri(folder), name, index })
  );
}

before(() => {
  createRepo("library", "sub.txt", "both.txt");
  createRepo("main", "a.txt", "both.txt", "packages/app/src/x.ts");
  // Two end with "sub", last one not initialized
  for (const name of ["libs/sub", "vendor/deep/sub", "libs/empty"]) {
    git("main", "submodule", "add", path.join(temp, "library"), name);
  }
  commit("main");
  git("main", "submodule", "deinit", "libs/empty");
  createRepo("one", "one.txt", "both.txt", "src/x.txt");
  createRepo("one/nested", "deep.txt");
  createRepo("one/one/nested", "deeper.txt");
  createRepo("two", "two.txt", "both.txt");
});

beforeEach(() => {
  openFolders({});
  mock.workspace.textDocuments = [];
  mock.settings["files.eol"] = { default: "\n" };
});

function change(name: string, from = "old", to = "new"): Op {
  return { kind: "diff", from: name, to: name, hunks: [{ start: 1, lines: [`-${from}`, `+${to}`] }] };
}

function create(name: string, text = "new"): Op {
  return { kind: "diff", to: name, hunks: [{ start: 0, lines: [`+${text}`] }] };
}

function remove(name: string, text = "old"): Op {
  return { kind: "diff", from: name, hunks: [{ start: 1, lines: [`-${text}`] }] };
}

function rename(from: string, to: string, ...hunks: Hunk[]): Op {
  return { kind: "diff", from, to, hunks };
}

function block(label: string, content = "new\n"): Op {
  return { kind: "file", label, content };
}

function unsure(label: string): Op {
  return { kind: "file", label, unsure: true, content: "new\n" };
}

function within(base: string, op: Op): Op {
  return { ...op, base } as Op;
}

const hunk: Hunk = { start: 1, lines: ["-old", "+new"] };

/**
 * Size and time of all files and folders, also those of Git
 */
function readDisk(): string[] {
  return fs.readdirSync(temp, { recursive: true }).map(name => {
    const { size, mtimeMs } = fs.lstatSync(path.join(temp, name.toString()));
    return `${name} ${size} ${mtimeMs}`;
  });
}

let { planPaste } = paste;

/**
 * Plan a paste, with the answers of the user to its questions. Each question is a label with its options.
 */
async function runPlan(
  ops: Op[],
  target?: vscode.Uri,
  answers: string[] = []
): Promise<{ plan: paste.Plan; questions: string[][] }> {
  const questions: string[][] = [];
  const disk = readDisk();
  mock.opened.length = 0;
  const plan = await planPaste(ops, target, async (label, options) => {
    const answer = answers[questions.length];
    questions.push([label, ...options.map(getName)]);
    return answer === undefined ? undefined : toUri(answer);
  });
  assert.deepEqual(readDisk(), disk);
  assert.deepEqual(mock.opened.filter(file => fs.realpathSync(file).includes("outside")), []);
  return { plan, questions };
}

/**
 * File, text before and after, old name of a renamed file
 */
type Row = [file: string, before?: string, after?: string, from?: string];

const changed = (file: string): Row => [file, "old\n", "new\n"];
const added = (file: string): Row => [file, undefined, "new\n"];
const deleted = (file: string): Row => [file, "old\n", undefined];

interface Result {
  changes: Row[];
  present: string[];
  ignored: string[];
  errors: string[];
  questions: string[][];
}

/**
 * Plan a paste and compare the result, in which omitted lists must be empty. All paths are relative to the temporary
 * folder.
 */
async function check(
  ops: Op[],
  expected: Partial<Result>,
  target?: string,
  ...answers: string[]
): Promise<paste.Plan> {
  const { plan, questions } = await runPlan(ops, target === undefined ? undefined : toUri(target), answers);
  const { changes, ...lists } = plan;
  const rows = changes.map(({ uri, from, before: old, after: text }) =>
    [getName(uri), old, text, ...(from ? [getName(from)] : [])]
  );
  const empty: Result = { changes: [], present: [], ignored: [], errors: [], questions: [] };
  assert.deepEqual({ changes: rows, ...lists, questions }, { ...empty, ...expected });
  return plan;
}

async function apply(plan: paste.Plan): Promise<void> {
  const edit = paste.toWorkspaceEdit(plan) as unknown as mock.WorkspaceEdit;
  assert.equal(await mock.workspace.applyEdit(edit, { isRefactoring: true }), true);
}

test("finds files outside of a workspace folder in its repository", async () => {
  openFolders({ app: "main/packages/app" });
  const changes = [changed("main/packages/app/src/x.ts"), changed("main/a.txt")];
  await check([change("packages/app/src/x.ts"), change("a.txt")], { changes });
  // Path as in workspace
  await check([change("src/x.ts")], { changes: changes.slice(0, 1) });
});

test("takes the first root in which all diffs fit", async () => {
  openFolders({ one: "one", two: "two" });
  const both = change("both.txt");
  await check([both], { changes: [changed("one/both.txt")] });
  await check([both], { changes: [changed("two/both.txt")] }, "two/two.txt");
  await check([both], { changes: [changed("two/both.txt")] }, "two");
  // New file: with others
  await check([create("new.txt"), both, change("two.txt")], {
    changes: [added("two/new.txt"), changed("two/both.txt"), changed("two/two.txt")],
  });
  // New files only: first root
  await check([create("new.txt")], { changes: [added("one/new.txt")] });
  await check([create("new.txt")], { changes: [added("two/new.txt")] }, "two");
  await check([create("two.txt", "old")], { present: ["two.txt"] });
});

test("decides for each diff if no root fits all", async () => {
  openFolders({ one: "one", two: "two" });
  const ops = [create("new.txt"), change("two.txt"), rename("one.txt", "1.txt"), remove("both.txt")];
  await check(ops, {
    changes: [
      added("one/new.txt"),
      changed("two/two.txt"),
      ["one/1.txt", "old\n", "old\n", "one/one.txt"],
      deleted("one/both.txt"),
    ],
  });
  // Later diffs see changes of earlier ones: third one fits only in second root
  await check([change("both.txt"), change("both.txt", "new", "newer"), change("both.txt"), change("one.txt")], {
    changes: [["one/both.txt", "old\n", "newer\n"], changed("two/both.txt"), changed("one/one.txt")],
  });
});

test("applies several operations for one file in their order", async () => {
  write("order/a.txt");
  write("order/b.txt");
  openFolders({ order: "order" });
  const changes = [changed("order/a.txt")];
  await check([change("a.txt", "old", "staged"), change("a.txt", "staged", "new")], { changes });
  await check([change("a.txt"), change("a.txt", "new", "old")], { present: ["a.txt"] });
  await check([block("order/a.txt", "block\n"), change("a.txt", "block", "new")], { changes });
  await check([create("c.txt", "block"), block("c.txt")], { changes: [added("order/c.txt")] });
  await check([create("c.txt"), remove("c.txt", "new")], { present: ["c.txt"] });
  await check([remove("a.txt"), create("a.txt")], { changes });

  // Renamed: one change for both names
  const renamed: Row = ["order/c.txt", "old\n", "new\n", "order/a.txt"];
  await check([rename("a.txt", "c.txt"), change("c.txt")], { changes: [renamed] });
  await check([rename("a.txt", "d.txt", hunk), rename("d.txt", "c.txt")], { changes: [renamed], present: ["d.txt"] });
  await check([rename("a.txt", "c.txt"), rename("c.txt", "a.txt")], { present: ["a.txt", "c.txt"] });
  await check([rename("a.txt", "c.txt"), remove("c.txt")], { changes: [deleted("order/a.txt")], present: ["c.txt"] });
  // One of the names stays in use: two files
  await check([rename("a.txt", "c.txt"), create("a.txt")], {
    changes: [changed("order/a.txt"), ["order/c.txt", undefined, "old\n"]],
  });
  await check([remove("b.txt"), rename("a.txt", "b.txt", hunk)], {
    changes: [changed("order/b.txt"), deleted("order/a.txt")],
  });
});

test("finds the files of a submodule", async () => {
  openFolders({ main: "main" });
  const ops = [change("sub.txt"), create("new.txt")];
  const changes = [changed("main/libs/sub/sub.txt"), added("main/libs/sub/new.txt")];
  await check(ops.map(op => within("libs/sub", op)), { changes });
  // Header line lost
  await check(ops, { changes });
  await check([change("a.txt"), change("sub.txt")], { changes: [changed("main/a.txt"), changes[0]] });
  await check([remove("sub.txt")], { changes: [deleted("main/libs/sub/sub.txt")] });
  await check([change("both.txt")], { changes: [changed("main/libs/sub/both.txt")] }, "main/libs/sub/sub.txt");
  // Same name in main repository
  await check([change("both.txt"), within("libs/sub", change("both.txt"))], {
    changes: [changed("main/both.txt"), changed("main/libs/sub/both.txt")],
  });
});

test("looks up submodules only if no other root fits", async t => {
  openFolders({ main: "main" });
  const lookup = t.mock.method(gitModule, "getSubmodules").mock;
  await check([change("a.txt"), create("new.txt"), within("libs/sub", change("sub.txt"))], {
    changes: [changed("main/a.txt"), added("main/new.txt"), changed("main/libs/sub/sub.txt")],
  });
  assert.equal(lookup.callCount(), 0);
  // Slow: once for all diffs
  await check([change("sub.txt"), change("none.txt"), within("other", change("a.txt"))], {
    changes: [changed("main/libs/sub/sub.txt")],
    errors: ["none.txt: file not found.", "other: repository not found."],
  });
  assert.equal(lookup.callCount(), 1);
});

test("finds the repository of a header line", async () => {
  const workspaces: [Record<string, string>, Record<string, string>][] = [
    // Name of workspace folder
    [{ first: "one", other: "two" }, { other: "two/both.txt", "first/nested": "one/nested/deep.txt" }],
    // One folder: own name not in path
    [{ one: "one" }, { nested: "one/nested/deep.txt", "one/nested": "one/one/nested/deeper.txt" }],
    // Repository of workspace folder, then submodules
    [{ src: "one/src" }, { nested: "one/nested/deep.txt", one: "one/one.txt" }],
    [{ app: "main/packages/app" }, { "libs/sub": "main/libs/sub/sub.txt", main: "main/a.txt" }],
    [{ app: "main/packages/app" }, { "deep/sub": "main/vendor/deep/sub/sub.txt" }],
  ];
  for (const [folders, files] of workspaces) {
    openFolders(folders);
    for (const [base, file] of Object.entries(files)) {
      await check([within(base, change(path.basename(file)))], { changes: [changed(file)] });
    }
  }
});

test("reports a repository that is missing or not certain", async () => {
  openFolders({ main: "main" });
  // Not initialized: empty folder in main repository. "sub": two submodules
  for (const base of ["libs/empty", "sub", "packages/app", "other"]) {
    const ops = [create("new.txt"), change("a.txt")].map(op => within(base, op));
    await check(ops, { errors: [`${base}: repository not found.`] });
  }
  // No search in other repositories
  await check([within("libs/sub", change("a.txt"))], { errors: ["a.txt: file not found."] });
});

test("takes the path of a diff as label", async () => {
  write("labels/src/util/a.ts");
  write("labels/src/x.ts");
  write("labels/lib/x.ts", "other\n");
  write("labels/lib/y.ts");
  write("labels/src/y.ts");
  openFolders({ labels: "labels" });
  await check([change("a.ts")], { changes: [changed("labels/src/util/a.ts")] });
  await check([remove("util/a.ts")], { changes: [deleted("labels/src/util/a.ts")] });
  await check([change("labels/src/x.ts")], { changes: [changed("labels/src/x.ts")] });
  // Only where it fits
  await check([change("x.ts")], { changes: [changed("labels/src/x.ts")] });
  await check([change("x.ts", "none")], { errors: ["x.ts: change 1 of 1 does not fit (not found)."] });
  // Several
  const questions = [["y.ts", "labels/lib/y.ts", "labels/src/y.ts"]];
  await check([change("y.ts")], { changes: [changed("labels/src/y.ts")], questions }, undefined, "labels/src/y.ts");
  await check([change("y.ts")], { errors: ["y.ts: no file chosen."], questions });
  await check([change("y.ts")], { changes: [changed("labels/lib/y.ts")] }, "labels/lib");
  // Only changed and deleted files
  await check([rename("a.ts", "b.ts")], { errors: ["a.ts: file not found."] });
});

test("names the change that does not fit", async () => {
  write("errors/a.txt", "one\ntwo\n");
  write("errors/more/a.txt", "other\n");
  openFolders({ errors: "errors" });
  const hunks = [{ start: 1, lines: ["-one", "+1"] }, { start: 2, lines: ["-none", "+2"] }];
  const errors = ["a.txt: change 2 of 2 does not fit (not found)."];
  await check([{ kind: "diff", from: "a.txt", to: "a.txt", hunks }], { errors });
  // First root
  openFolders({ errors: "errors", more: "errors/more" });
  await check([{ kind: "diff", from: "a.txt", to: "a.txt", hunks }], { errors });
  await check([change("none.txt"), remove("gone.txt"), change("a.txt", "one", "1")], {
    changes: [["errors/a.txt", "one\ntwo\n", "1\ntwo\n"]],
    present: ["gone.txt"],
    errors: ["none.txt: file not found."],
  });
  await check([{ kind: "error", message: "Message." }], { errors: ["Message."] });
});

test("finds the file of a label", async () => {
  write("my-project/src/util/a.ts");
  write("my-project/node_modules/b/src/util/a.ts");
  const changes = [changed("my-project/src/util/a.ts")];
  // Second name: other than on disk
  for (const name of ["my-project", "Project"]) {
    openFolders({ [name]: "my-project" });
    for (const label of ["a.ts", "util/a.ts", "src/util/a.ts", ".\\src\\util\\a.ts", "my-project/src/util/a.ts"]) {
      await check([block(label)], { changes });
    }
    await check([block(`${name}/src/util/a.ts`)], { changes });
    await check([block("a.ts", "old\n")], { present: ["a.ts"] });
  }
  // Path in repository, workspace folder below its root
  openFolders({ app: "main/packages/app" });
  for (const label of ["packages/app/src/x.ts", "app/src/x.ts", "x.ts"]) {
    await check([block(label)], { changes: [changed("main/packages/app/src/x.ts")] });
  }
});

test("asks for one of several files with the same name", async () => {
  const names = ["same/package.json", "same/packages/a/package.json", "same/packages/b/package.json"];
  names.forEach(name => write(name));
  openFolders({ same: "same" });
  const ops = [block("package.json")];
  const questions = [["package.json", ...names]];
  for (const name of names) {
    await check(ops, { changes: [changed(name)], questions }, undefined, name);
    await check(ops, { changes: [changed(name)] }, name);
  }
  await check(ops, { changes: [changed(names[1])] }, "same/packages/a");
  await check(ops, { changes: [changed(names[0])], questions }, "same/packages", names[0]);
  await check(ops, { errors: ["package.json: no file chosen."], questions });
  // Longer label: only one
  await check([block("a/package.json")], { changes: [changed(names[1])] });

  // Path in each workspace folder first
  openFolders({ b: "same/packages/b", a: "same/packages/a" });
  await check(ops, { errors: ["package.json: no file chosen."], questions: [["package.json", names[2], names[1]]] });
  await check([block("a/package.json")], { changes: [changed(names[1])] });
});

test("finds names with characters of a pattern", async () => {
  const names = ["[id]/page.tsx", "{a,b}/!c.ts", "(group)/[...slug]/d e.ts"];
  names.forEach(name => write(`special/app/${name}`));
  // Match the pattern of first name too
  write("special/app/xidx/page.tsx");
  write("special/app/i/page.tsx");
  openFolders({ special: "special" });
  for (const name of names) {
    await check([block(name)], { changes: [changed(`special/app/${name}`)] });
    await check([change(name)], { changes: [changed(`special/app/${name}`)] });
  }
});

test("ignores a block below prose", async () => {
  write("prose/Dockerfile");
  write("prose/NOTICE");
  write("prose/docs/a.md");
  openFolders({ prose: "prose" });
  await check([unsure("Dockerfile")], { changes: [changed("prose/Dockerfile")] });
  // Folder, not allowed path, on Windows and macOS same name as a file
  const labels = ["Example", "docs", "Option 1: use the helper", "Notice", "Replace `a()` in `docs/*.md` with"];
  await check([...labels, "Example"].map(unsure), { ignored: labels });
});

test("finds the folder of a new file", async () => {
  write("new/src/util/a.ts");
  write("new/src/one/index.ts");
  write("new/src/two/deep/index.ts");
  write("new/lib/two/index.ts");
  write("new/lib/node_modules/one/index.ts");
  write("new/shared/a.ts");
  write("shared/src/b.ts");
  openFolders({ new: "new", Common: "shared" });
  const folders: [label: string, file: string, target?: string][] = [
    ["b.txt", "new/src/b.txt", "new/src"],
    // Folder exists
    ["src/new.ts", "new/src/new.ts"],
    ["src/new.ts", "shared/src/new.ts", "shared/src/b.ts"],
    ["shared/new.ts", "new/shared/new.ts"],
    // Name of workspace folder, also the one on disk
    ["Common/x/new.ts", "shared/x/new.ts"],
    ["shared/x/new.ts", "shared/x/new.ts"],
    ["new/x/new.ts", "new/x/new.ts", "shared"],
    // Only folder with this end of the path
    ["util/new.ts", "new/src/util/new.ts"],
    ["util/new.ts", "new/src/util/new.ts", "shared"],
    ["two/deep/new.ts", "new/src/two/deep/new.ts"],
    ["one/new.ts", "new/src/one/new.ts"],
    // None or several
    ["other/x/new.ts", "new/other/x/new.ts"],
    ["other/x/new.ts", "shared/other/x/new.ts", "shared"],
    ["two/new.ts", "new/two/new.ts"],
  ];
  for (const [label, file, target] of folders) {
    await check([block(label)], { changes: [added(file)] }, target);
  }

  // No folder in label, target not a folder
  for (const target of [undefined, "new/src/util/a.ts"]) {
    const questions = [["b.txt"]];
    await check([block("b.txt")], { changes: [added("new/x/b.txt")], questions }, target, "new/x/b.txt");
    await check([block("b.txt")], { errors: ["b.txt: no file chosen."], questions }, target);
  }
  // Second version of same file
  await check(
    [block("b.txt", "first\n"), block("b.txt")],
    { changes: [added("new/x/b.txt")], questions: [["b.txt"]] },
    undefined,
    "new/x/b.txt"
  );

  // Path in repository, workspace folder below its root
  openFolders({ app: "main/packages/app" });
  await check([block("packages/app/src/new.ts")], { changes: [added("main/packages/app/src/new.ts")] });
  await check([block("packages/app/new.ts")], { changes: [added("main/packages/app/new.ts")] });
});

test("works without a workspace folder", async () => {
  write("alone/a.txt");
  const questions = [["src/b.txt"]];
  for (const op of [block("src/b.txt"), create("src/b.txt")]) {
    await check([op], { changes: [added("alone/b.txt")], questions }, "alone/a.txt", "alone/b.txt");
  }
  for (const op of [block("a.txt"), change("a.txt")]) {
    await check([op], { changes: [changed("alone/a.txt")] }, "alone/a.txt");
  }
  await check([change("a.txt")], { changes: [changed("main/a.txt")] }, "main/both.txt");
  await check([block("b.txt")], { changes: [added("alone/b.txt")] }, "alone");
  await check([change("a.txt")], { errors: ["a.txt: file not found."] });
  await check([remove("a.txt")], { present: ["a.txt"] });

  // Never saved: not a file in current folder
  const uri = { scheme: "untitled", path: "Untitled-1", fsPath: "Untitled-1" } as vscode.Uri;
  const { plan } = await runPlan([change("package.json")], uri);
  assert.deepEqual(plan.errors, ["package.json: file not found."]);
});

test("knows only the workspace folders without Git", async () => {
  openFolders({ app: "main/packages/app", main: "main" });
  const { PATH } = process.env;
  process.env.PATH = "";
  // git.ts remembers the path of Git
  for (const name of ["../git", "../paste"]) {
    delete require.cache[require.resolve(name)];
  }
  ({ planPaste } = await import("../paste"));
  try {
    await check([change("src/x.ts")], { changes: [changed("main/packages/app/src/x.ts")] });
    await check([within("libs/sub", change("sub.txt"))], { changes: [changed("main/libs/sub/sub.txt")] });
    await check([within("deep/sub", change("sub.txt"))], { errors: ["deep/sub: repository not found."] });
    await check([create("a.txt")], { changes: [added("main/packages/app/a.txt")] });
  } finally {
    process.env.PATH = PATH;
    ({ planPaste } = paste);
  }
});

test("reads unsaved text and converts line endings", async () => {
  write("unsaved/a.txt");
  write("unsaved/b.txt", "one\r\nold\r\n");
  openFolders({ unsaved: "unsaved" });
  mock.workspace.textDocuments = [mock.createDocument(toUri("unsaved/a.txt"), "plaintext", "unsaved\r\nold", true)];
  await check([{ kind: "diff", from: "a.txt", to: "a.txt", hunks: [{ lines: ["-old", "+new"] }] }], {
    changes: [["unsaved/a.txt", "unsaved\nold", "unsaved\nnew"]],
  });
  await check([block("a.txt", "unsaved\nold\n")], { present: ["a.txt"] });
  await check([block("b.txt", "one\nold\n")], { present: ["b.txt"] });
  // Folder: VS Code cannot open it
  fs.mkdirSync(path.join(temp, "unsaved/c.txt"));
  await check([create("c.txt"), block("unsaved/c.txt")], { errors: ["c.txt", "unsaved/c.txt"].map(name =>
    `${name}: VS Code cannot open it as text.`
  ) });
});

test("keeps the final newline of a replaced file", async () => {
  openFolders({ newline: "newline" });
  const texts: [before: string | undefined, content: string, after: string][] = [
    ["old\n", "new\n", "new\n"],
    ["old", "new\n", "new"],
    ["old", "new\n\n", "new"],
    ["old\n", "new\n\n", "new\n\n"],
    ["old\n", "new", "new\n"],
    ["old", "new", "new"],
    ["", "new\n", "new\n"],
    ["", "new", "new\n"],
    [undefined, "new", "new\n"],
    [undefined, "", ""],
    ["old", "", ""],
  ];
  for (const [old, content, text] of texts) {
    fs.rmSync(path.join(temp, "newline"), { recursive: true, force: true });
    fs.mkdirSync(path.join(temp, "newline"));
    if (old !== undefined) {
      write("newline/a.txt", old);
    }
    await check([block("newline/a.txt", content)], { changes: [["newline/a.txt", old, text]] });
  }
});

test("refuses a block that leaves out code", async () => {
  const comments = [
    "// ... existing code ...",
    "  //...",
    "/* ... */",
    "/** ... */",
    "# ... rest of the file",
    "// \u2026 existing code \u2026",
    "#\u2026",
    "<!-- ... -->",
    "-- ... other columns",
    ";; ...",
    "% ...",
    "  {/* ... other items ... */}",
    "{{!-- ... --}}",
    "{# ... #}",
    "<%# ... %>",
    "function a() { /* ... */ }",
    "call(/* ... */);",
    "return a; // ...",
  ];
  const code = [
    "const all = [...items, ...others];",
    "  ...options,",
    "return { ...state };",
    "function log(...args) {",
    "def a(): ...",
    "    ...",
    "// waits for the result ...",
    "// TODO",
    'const url = "https://...";',
    '<a href="#...">',
    "//".repeat(5000),
    "-".repeat(10000),
  ];
  write("left/a.ts");
  openFolders({ left: "left" });
  for (const line of comments) {
    const content = `one\n${line}\ntwo\n`;
    await check([block("a.ts", content)], { errors: ["a.ts: the block leaves out code."] });
    await check([block("left/b.ts", content)], { changes: [["left/b.ts", undefined, content]] });
  }
  for (const line of code) {
    const content = `one\n${line}\ntwo\n`;
    await check([block("a.ts", content)], { changes: [["left/a.ts", "old\n", content]] });
  }
  // Comment of the file itself
  const text = "one\n  // ... and more\n";
  write("left/a.ts", text);
  await check([block("a.ts", `// ... and more\n${text}`)], {
    changes: [["left/a.ts", text, `// ... and more\n${text}`]],
  });
});

test("compares new, deleted and renamed files with those on disk", async () => {
  write("table/a.txt");
  write("table/b.txt");
  write("table/long.txt", "old\nmore\n");
  write("table/new.txt", "new\n");
  openFolders({ table: "table" });
  const rows: [Op, Partial<Result>][] = [
    [change("a.txt"), { changes: [changed("table/a.txt")] }],
    [change("new.txt"), { present: ["new.txt"] }],
    [block("a.txt", "old\n"), { present: ["a.txt"] }],
    [create("x/c.txt"), { changes: [added("table/x/c.txt")] }],
    [{ kind: "diff", to: "c.txt", hunks: [] }, { changes: [["table/c.txt", undefined, ""]] }],
    [create("new.txt"), { present: ["new.txt"] }],
    [create("a.txt"), { errors: ["a.txt: already exists with other content."] }],
    [remove("a.txt"), { changes: [deleted("table/a.txt")] }],
    [remove("c.txt"), { present: ["c.txt"] }],
    [remove("long.txt"), { errors: ["long.txt: has other content than the diff."] }],
    [remove("a.txt", "other"), { errors: ["a.txt: change 1 of 1 does not fit (not found)."] }],
    [{ kind: "diff", from: "long.txt", hunks: [] }, { changes: [["table/long.txt", "old\nmore\n", undefined]] }],
    [rename("a.txt", "x/c.txt"), { changes: [["table/x/c.txt", "old\n", "old\n", "table/a.txt"]] }],
    [rename("a.txt", "c.txt", hunk), { changes: [["table/c.txt", "old\n", "new\n", "table/a.txt"]] }],
    [rename("c.txt", "a.txt", hunk), { changes: [changed("table/a.txt")] }],
    [rename("c.txt", "new.txt", hunk), { present: ["new.txt"] }],
    [rename("c.txt", "a.txt"), { present: ["a.txt"] }],
    [rename("a.txt", "b.txt"), { errors: ["b.txt: already exists."] }],
    [rename("c.txt", "d.txt"), { errors: ["c.txt: file not found."] }],
  ];
  for (const [op, expected] of rows) {
    await check([op], expected);
  }
});

test("renames a file if only the case of its name changes", { skip: process.platform === "linux" }, async () => {
  write("case/src/a.txt");
  openFolders({ case: "case" });
  // Same file under two names: one change
  await check([change("src/a.txt", "old", "staged"), change("SRC/A.txt", "staged", "new")], {
    changes: [changed("case/src/a.txt")],
  });
  // Case of a folder: stays, even if its files are renamed
  await check([rename("src/a.txt", "SRC/a.txt", hunk)], { changes: [changed("case/src/a.txt")] });
  for (const to of ["src/A.txt", "SRC/A.TXT"]) {
    const [name] = fs.readdirSync(path.join(temp, "case/src"));
    const ops = [rename(`src/${name}`, to)];
    await check(ops, { changes: [[`case/${to}`, "old\n", "old\n", `case/src/${name}`]] });
    await check([...ops, change(to)], { changes: [[`case/${to}`, "old\n", "new\n", `case/src/${name}`]] });
    // Not with workspace edit: VS Code ignores it
    fs.renameSync(path.join(temp, "case/src", name), path.join(temp, "case", to));
    await check(ops, { present: [to] });
  }
});

test("refuses paths that are not allowed", async () => {
  write("outside/a.txt");
  openFolders({ main: "main" });
  const paths: [name: string, cleaned?: string][] = [
    ["/outside/a.txt"],
    ["\\\\server\\outside\\a.txt", "//server/outside/a.txt"],
    ["C:/outside/a.txt"],
    ["C:a.txt"],
    ["a.txt:stream"],
    ["../outside/a.txt"],
    ["./../outside/a.txt", "../outside/a.txt"],
    ["packages\\..\\..\\outside\\a.txt", "packages/../../outside/a.txt"],
    ["packages/.. /a.txt"],
    [".git/config"],
    ["libs/sub/.GIT"],
    [".git. ./hooks/pre-commit"],
    ["git~1/config"],
    ["packages/"],
  ];
  for (const [name, cleaned = name] of paths) {
    const errors = [`${cleaned}: path not allowed.`];
    const ops = [
      change(name), create(name), remove(name), rename(name, "b.txt"), rename("a.txt", name),
      within(name, change("a.txt")), block(name),
    ];
    // Together: each one refused
    await check(ops, { errors });
    await check([unsure(name)], { ignored: [name] });
  }

  // Exists from root of the drive, not from that of the repository
  const name = path.relative(path.parse(temp).root, path.join(temp, "outside/a.txt")).split(path.sep).join("/");
  await check([remove(name)], { present: [name] });
  await check([remove(name), block(name)], { changes: [added(`main/${name}`)] });
  openFolders({});
  const errors = [`${name}: no file chosen.`];
  await check([remove(name), block(name)], { errors, present: [name], questions: [[name]] });
});

test("refuses links that lead out of the root", async () => {
  // Fake ".git": enough for header line, no slow search for submodules
  ["outside/repo/secret.txt", "outside/repo/.git/HEAD", "links/.git/hooks/a.sample", "links/a.txt", "links/src/b.txt"]
    .forEach(name => write(name));
  // junction: no administrator needed on Windows
  const link = (target: string, name: string) =>
    fs.symlinkSync(path.join(temp, target), path.join(temp, "links", name), "junction");
  link("outside/repo", "out");
  link("outside/none", "gone.txt");
  link("links/.git/hooks", "hooks");
  link("links/src", "inside");
  openFolders({ links: "links" });

  const names = ["out/secret.txt", "out/new.txt", "out/new/new.txt", "gone.txt", "gone.txt/new.txt", "hooks/new.txt"];
  for (const name of names) {
    const errors = [`${name}: path not allowed.`];
    await check([create(name), block(name)], { errors });
    await check([rename("a.txt", name)], { errors });
    await check([unsure(name)], { ignored: [name] });
  }
  for (const name of ["out/secret.txt", "gone.txt"]) {
    await check([change(name), remove(name), rename(name, "c.txt")], { errors: [`${name}: path not allowed.`] });
  }
  await check([remove("out/new.txt")], { errors: ["out/new.txt: path not allowed."] });
  await check([within("out", change("secret.txt"))], { errors: ["out: path not allowed."] });
  await check([block("new.txt")], { errors: ["new.txt: path not allowed."] }, "links/out");
  // Found by search
  await check([block("secret.txt"), change("secret.txt")], { errors: ["secret.txt: path not allowed."] });

  // Link inside root: one file with two names
  await check([change("inside/b.txt", "old", "staged"), change("src/b.txt", "staged", "new")], {
    changes: [changed("links/inside/b.txt")],
  });
  await check([block("b.txt")], { changes: [changed("links/inside/b.txt")] });
});

test("keeps the names of the workspace for a folder that is a link", async () => {
  fs.symlinkSync(path.join(temp, "main"), path.join(temp, "linked"), "junction");
  openFolders({ linked: "linked" });
  // Git returns "main"
  await check([change("a.txt"), within("libs/sub", change("sub.txt"))], {
    changes: [changed("linked/a.txt"), changed("linked/libs/sub/sub.txt")],
  });
  await check([change("a.txt")], { changes: [changed("linked/a.txt")] }, "linked/packages/app/src/x.ts");
  // Link into a repository: no name for its root
  fs.symlinkSync(path.join(temp, "main/packages/app"), path.join(temp, "linked-app"), "junction");
  openFolders({ app: "linked-app" });
  await check([change("a.txt"), change("src/x.ts")], {
    changes: [changed("main/a.txt"), changed("linked-app/src/x.ts")],
  });
});

/**
 * Edits for one change, without paths
 */
function createEdits(before?: string, after?: string, from?: string): unknown[] {
  const [uri, oldUri] = ["a.txt", from ?? ""].map(toUri);
  const changes = [{ uri, before, after, ...(from && { from: oldUri }) }];
  const plan = { changes, present: [], ignored: [], errors: [] };
  const { edits } = paste.toWorkspaceEdit(plan) as unknown as mock.WorkspaceEdit;
  return edits.map(edit => {
    assert.equal(edit.file, uri.fsPath);
    switch (edit.kind) {
      case "create":
        return edit.ignoreIfExists ? ["keep"] : ["create", Buffer.from(edit.contents ?? "").toString()];
      case "delete":
        return ["delete"];
      case "rename":
        return ["rename", path.basename(edit.from)];
      case "replace": {
        const { start, end } = edit.range;
        return ["replace", start.line, start.character, end.line, end.character, edit.text];
      }
    }
  });
}

test("creates an edit for each kind of change", () => {
  assert.deepEqual(createEdits("old\n"), [["delete"]]);
  // Empty text edit: one undo takes back all files
  const renamed = [["rename", "b.txt"], ["keep"]];
  assert.deepEqual(createEdits("old\n", "old\n", "b.txt"), [...renamed, ["replace", 1, 0, 1, 0, ""]]);
  assert.deepEqual(createEdits("old\n", "new\n", "b.txt"), [...renamed, ["replace", 0, 0, 1, 0, "new\n"]]);

  const text = "one\n\u00fc\n";
  for (const [setting, eol] of [["auto", os.EOL], ["\n", "\n"], ["\r\n", "\r\n"]]) {
    mock.settings["files.eol"] = { default: setting };
    assert.deepEqual(createEdits(undefined, text), [["create", text.replace(/\n/g, eol)], ["replace", 2, 0, 2, 0, ""]]);
  }
});

test("puts the text edits together behind those of files", () => {
  const [a, b, c, d, e] = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"].map(toUri);
  const changes = [
    { uri: a, before: "old\n", after: "new\n" },
    { uri: b, before: "old\n" },
    { uri: c, after: "new\n" },
    { uri: d, from: e, before: "old\n", after: "old\n" },
  ];
  const edit = paste.toWorkspaceEdit({ changes, present: [], ignored: [], errors: [] }) as unknown as mock.WorkspaceEdit;
  assert.deepEqual(edit.edits.map(({ kind, file }) => `${kind} ${path.basename(file)}`), [
    "delete b.txt",
    "create c.txt",
    "rename d.txt",
    "create d.txt",
    "replace a.txt",
    "replace c.txt",
    "replace d.txt",
  ]);
});

test("replaces only the changed lines", () => {
  const texts: [before: string, after: string, ...edit: (number | string)[]][] = [
    ["1\n2\n3\n", "1\nb\n3\n", 1, 0, 2, 0, "b\n"],
    ["1\n2\n3\n4\n", "1\nb\n3\nd\n", 1, 0, 4, 0, "b\n3\nd\n"],
    // Added and removed lines
    ["1\n2\n", "1\nb\n2\n", 1, 0, 1, 0, "b\n"],
    ["1\n2\n", "1\n2\nb\n", 2, 0, 2, 0, "b\n"],
    ["1\n2\n", "b\n1\n2\n", 0, 0, 0, 0, "b\n"],
    ["1\n2\n3\n", "1\n3\n", 1, 0, 2, 0, ""],
    // Same line several times
    ["1\n1\n", "1\n1\n1\n", 2, 0, 2, 0, "1\n"],
    ["1\n1\n1\n", "1\n", 1, 0, 3, 0, ""],
    // Empty text, final newline
    ["", "1\n", 0, 0, 0, 0, "1\n"],
    ["1\n", "", 0, 0, 1, 0, ""],
    ["1\n2", "1\nb", 1, 0, 1, 1, "b"],
    ["1\n2", "1\n2\n", 1, 0, 1, 1, "2\n"],
    ["1\n2\n", "1\n2", 1, 0, 2, 0, "2"],
    ["1", "1\n2", 0, 0, 0, 1, "1\n2"],
    ["1\n2", "1", 0, 0, 1, 1, "1"],
  ];
  for (const [old, text, ...edit] of texts) {
    assert.deepEqual(createEdits(old, text), [["replace", ...edit]], JSON.stringify([old, text]));
  }
});

/**
 * Text of all files in a folder by their path, without those of Git
 */
function readFiles(folder: string): Record<string, string> {
  const names = fs.readdirSync(path.join(temp, folder), { recursive: true }).map(name => name.toString());
  return Object.fromEntries(names
    .filter(name => !name.includes(".git") && fs.statSync(path.join(temp, folder, name)).isFile())
    .map(name => [name.split(path.sep).join("/"), fs.readFileSync(path.join(temp, folder, name), "utf8")])
  );
}

test("gives only present files for a diff of Git that was pasted before", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
  for (const repo of ["origin", "again"]) {
    for (const name of ["changed.txt", "renamed.txt", "src/util/deep.txt"]) {
      write(`${repo}/${name}`, lines.join(""));
    }
    write(`${repo}/deleted.txt`);
    write(`${repo}/crlf.txt`, "one\r\ntwo\r\n");
    write(`${repo}/open.txt`, "one\ntwo");
    createRepo(repo);
  }
  git("again", "submodule", "add", path.join(temp, "origin"), "libs/sub");
  commit("again");
  const old = readFiles("again");

  // Same changes in both repositories
  const text = [...lines.slice(0, 2), "new\n", ...lines.slice(3, 25), ...lines.slice(27)].join("");
  const repos = ["again", "again/libs/sub"];
  for (const repo of repos) {
    write(`${repo}/changed.txt`, text);
    write(`${repo}/moved/name.txt`, text);
    ["deleted.txt", "renamed.txt"].forEach(name => fs.unlinkSync(path.join(temp, repo, name)));
    write(`${repo}/src/util/new file.txt`, "new\n");
    write(`${repo}/empty.txt`, "");
    write(`${repo}/crlf.txt`, "one\r\nnew\r\ntwo\r\n");
    write(`${repo}/open.txt`, "one\nnew");
  }
  const wanted = readFiles("again");
  const [main, submodule] = repos.map(repo => {
    git(repo, "add", ".");
    return git(repo, "diff", "HEAD", "-M", "--ignore-submodules");
  });
  assert.match(main, /^rename from renamed.txt\nrename to moved\/name.txt$/m);

  openFolders({ again: "again" });
  const header = "# Submodule: libs/sub\n";
  // Second one: header line lost, all diffs fit only in submodule
  for (const [diff, isWanted] of [
    [`${main}\n${header}${submodule}`, () => true],
    [submodule, (name: string) => name.startsWith("libs/sub/")],
  ] as const) {
    for (const repo of repos) {
      // Not added: reset keeps new files
      git(repo, "add", ".");
      git(repo, "reset", "--hard");
    }
    assert.deepEqual(readFiles("again"), old);
    if (diff === submodule) {
      fs.unlinkSync(path.join(temp, "again/open.txt"));
    }
    const untouched = readFiles("again");

    const ops = parse(`Text\n\n\`\`\`diff\n${diff}\`\`\`\n`);
    const { plan } = await runPlan(ops);
    assert.deepEqual([plan.changes.length, plan.present, plan.errors], [ops.length, [], []]);
    await apply(plan);
    const expected = [
      ...Object.entries(untouched).filter(([name]) => !isWanted(name)),
      ...Object.entries(wanted).filter(([name]) => isWanted(name)),
    ];
    assert.deepEqual(readFiles("again"), Object.fromEntries(expected));
    await check(ops, { present: ops.map(op => op.kind === "diff" ? op.to ?? op.from ?? "" : "") });
  }
});

test("looks nowhere else for a file that is already deleted", async () => {
  createRepo("gone", "index.txt", "lib/index.txt");
  openFolders({ gone: "gone" });
  await check([remove("index.txt")], { changes: [deleted("gone/index.txt")] });
  fs.unlinkSync(path.join(temp, "gone/index.txt"));
  await check([remove("index.txt")], { present: ["index.txt"] });
});

test("refuses a staged diff again if an unstaged one changed the same line", async () => {
  write("twice/a.txt");
  openFolders({ twice: "twice" });
  const ops = [change("a.txt", "old", "staged"), change("a.txt", "staged", "new")];
  await check(ops, { changes: [changed("twice/a.txt")] });
  write("twice/a.txt", "new\n");
  await check(ops, { present: ["a.txt"], errors: ["a.txt: change 1 of 1 does not fit (not found)."] });
});
