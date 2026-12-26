/**
 * Reads short answers of an LLM, then the diffs that Git creates for random files
 */
import { strict as assert } from "assert";
import { spawnSync } from "child_process";
import * as fs from "fs";
import { test } from "node:test";
import * as os from "os";
import * as path from "path";
import { fence } from "../fence";
import { Hunk, Op, parse } from "../parse";

/**
 * Parse an answer given as lines
 */
function read(...lines: string[]): Op[] {
  return parse(lines.join("\n"));
}

/**
 * Parse a block with the info string "diff"
 */
function readDiff(...lines: string[]): Op[] {
  return read("```diff", ...lines, "```");
}

function createFile(label: string, content: string): Op {
  return { kind: "file", label, content };
}

function createDiff(names: { base?: string; from?: string; to?: string }, ...hunks: Hunk[]): Op {
  return { kind: "diff", ...names, hunks };
}

function createError(message: string): Op {
  return { kind: "error", message };
}

const NO_NAME = createError("A diff without a file name cannot be pasted.");

const both = (name: string) => ({ from: name, to: name });
const changed: Hunk = { start: 1, lines: ["-old", "+new"] };

/**
 * Lines of a diff that changes the only line of a file
 */
function createChange(name: string): string[] {
  return [`--- a/${name}`, `+++ b/${name}`, "@@ -1 +1 @@", "-old", "+new"];
}

test("reads files and diffs between prose", () => {
  const ops = read(
    "Sure, this file is new:",
    "",
    "src/util/text.ts:",
    "```ts",
    "export const trim = (s: string) => s.trim();",
    "```",
    "",
    "Use it like this.",
    "```ts",
    "trim(' a ');",
    "```",
    "The other files change:",
    "```diff",
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    " const c = 4;",
    "# Submodule: libs/sub",
    "diff --git a/sub.txt b/sub.txt",
    "--- a/sub.txt",
    "+++ b/sub.txt",
    "@@ -1,2 +1,2 @@",
    " sub 1",
    "-sub 2",
    "+sub 3",
    "```",
    "",
    "Tell me if something is missing."
  );
  assert.deepEqual(ops, [
    createFile("src/util/text.ts", "export const trim = (s: string) => s.trim();\n"),
    createDiff(both("src/a.ts"), {
      start: 1,
      lines: [" const a = 1;", "-const b = 2;", "+const b = 3;", " const c = 4;"],
    }),
    createDiff({ base: "libs/sub", ...both("sub.txt") }, { start: 1, lines: [" sub 1", "-sub 2", "+sub 3"] }),
  ]);
});

test("finds nothing in a text without diffs and files", () => {
  assert.deepEqual(parse(""), []);
  assert.deepEqual(read("# Title", "", "Run this command.", "```sh", "npm install", "```", "Done."), []);
  // Neither names nor "@@": example
  assert.deepEqual(readDiff("-old", "+new"), []);
});

test("converts all line breaks", () => {
  const text = "a.txt:\n```\none\n\ntwo\n```\n";
  for (const lineBreak of ["\n", "\r\n", "\r"]) {
    assert.deepEqual(parse(text.replace(/\n/g, lineBreak)), [createFile("a.txt", "one\n\ntwo\n")]);
  }
});

test("opens and closes a block only with a fence", () => {
  const blocks: [string[], string][] = [
    [["```", "```"], ""],
    [["~~~md", "```", "~~", "~~~"], "```\n~~\n"],
    [["```", "~~~", "~~~~ Notes ~~~~", "```"], "~~~\n~~~~ Notes ~~~~\n"],
    [["````md", "```ts", "```", "`````"], "```ts\n```\n"],
    [["```", "    ```", "   ``` "], "    ```\n"],
  ];
  for (const [lines, content] of blocks) {
    assert.deepEqual(read("a.md:", ...lines, "Text"), [createFile("a.md", content)]);
  }
  for (const line of ["``", "~~", "    ```", "```a```"]) {
    assert.deepEqual(read("a.md:", line, "one"), []);
  }
});

test("reads blocks without a line between them", () => {
  const ops = read("a.txt:", "```", "one", "```", "```diff", ...createChange("b.txt"), "```", "```", "example", "```");
  assert.deepEqual(ops, [createFile("a.txt", "one\n"), createDiff(both("b.txt"), changed)]);
});

test("reads a file whose fence is not longer than those in it", () => {
  const blocks = [
    ["# Title", "```ts", "one();", "```", "", "````md", "```", "````", "End"],
    // Only one level
    ["```md", "```ts", "```"],
  ];
  for (const lines of blocks) {
    assert.deepEqual(read("a.md:", "```md", ...lines, "```", "Text"), [createFile("a.md", `${lines.join("\n")}\n`)]);
  }
});

test("keeps fences in the lines of a diff", () => {
  const lines = [" ```ts", "-old", "+```", " ```"];
  assert.deepEqual(readDiff("--- a/a.md", "+++ b/a.md", "@@ -1,3 +1,3 @@", ...lines), [
    createDiff(both("a.md"), { start: 1, lines }),
  ]);
});

test("reads blocks in a list", () => {
  const diff = ["# Submodule: sub", "--- a/b.txt", "+++ b/b.txt", "@@ -1,2 +1,2 @@", " ```", "-old", "+new"];
  const ops = read(
    "1. `src/a.py`:",
    "",
    "   ```py",
    "   def a():",
    "",
    "       return 1",
    "   ```",
    "",
    "2. Then this:",
    "   ```",
    ...diff.map(line => `   ${line}`),
    "   ```",
    // Only fences indented
    "3. src/c.py",
    "   ```py",
    "def c():",
    "    return 1",
    "   ```"
  );
  assert.deepEqual(ops, [
    createFile("src/a.py", "def a():\n\n    return 1\n"),
    createDiff({ base: "sub", ...both("b.txt") }, { start: 1, lines: [" ```", "-old", "+new"] }),
    createFile("src/c.py", "def c():\n    return 1\n"),
  ]);
});

test("reports a block without an end", () => {
  const file = ["a.txt:", "```", "one", "```", ""];
  const blocks: [string[], string][] = [
    [["src/b.ts:", "```ts", "one();"], "block for src/b.ts"],
    [["Example:", "", "```diff", ...createChange("b.txt"), " ```"], "block for Example"],
    [["b.md:", "```md", "```ts", "one();", "```"], "block for b.md"],
    [["```diff", ...createChange("b.txt")], "last block"],
    [["```"], "last block"],
  ];
  for (const [lines, name] of blocks) {
    assert.deepEqual(read(...file, ...lines), [
      createFile("a.txt", "one\n"),
      createError(`The ${name} has no end. The answer was probably cut off.`),
    ]);
  }
});

test("reads a path above a block", () => {
  const block = ["```", "one", "```"];
  for (const label of [
    "src/a.ts",
    "src/a.ts:",
    "src/a.ts :",
    "- src/a.ts:",
    "* `src/a.ts`:",
    "1. **src/a.ts**",
    "2) src/a.ts",
    "**src/a.ts:**",
    "**`src/a.ts`**:",
    "**1. `src/a.ts`**",
    "### 1. `src/a.ts`",
    "# src/a.ts #",
  ]) {
    const expected = [createFile("src/a.ts", "one\n")];
    assert.deepEqual(read(label, ...block), expected, label);
    assert.deepEqual(read("Text", label, "", ...block), expected, label);
    assert.deepEqual(read(label, "", "", ...block), [], label);
    assert.deepEqual(read(label, "Text", ...block), [], label);
  }
  for (const label of ["a.ts", ".gitignore", "src/Makefile", "app/[id]/page.tsx", "__init__.py"]) {
    assert.deepEqual(read(label, ...block), [createFile(label, "one\n")]);
  }
});

test("marks a label that can be prose", () => {
  const labels: [string, string][] = [
    ["Dockerfile:", "Dockerfile"],
    ["**Example:**", "Example"],
    ["my - file # 1.ts:", "my - file # 1.ts"],
    ["Replace `foo()` in `src/a.ts` with:", "Replace `foo()` in `src/a.ts` with"],
    ["Replace src/a.ts:5-10 with:", "Replace src/a.ts:5-10 with"],
    ["`a.ts` or `b.ts`:", "`a.ts` or `b.ts`"],
    ["**a.ts** or **b.ts**:", "**a.ts** or **b.ts**"],
  ];
  for (const [line, label] of labels) {
    assert.deepEqual(read(line, "```", "one", "```"), [{ kind: "file", label, unsure: true, content: "one\n" }]);
  }
  for (const line of ["Dockerfile", "See src/a.ts", "src/a.ts (new)", "a.ts:5", "`a.b()`", ":"]) {
    assert.deepEqual(read(line, "```", "one", "```"), []);
  }
});

test("reports a copied selection", () => {
  for (const [line, label] of [["src/a.ts:5-10", "src/a.ts:5-10"], ["**my file.ts:7-7**:", "my file.ts:7-7"]]) {
    assert.deepEqual(read(line, "```ts", "one();", "```"), [
      createError(`${label} is a selection and cannot be pasted.`),
    ]);
  }
});

test("reads a diff whose fence does not say so", () => {
  const block = ["```", ...createChange("src/a.ts"), "```"];
  const expected = [createDiff(both("src/a.ts"), changed)];
  for (const label of ["", "Text.", "Apply this:", "src/a.ts:", "src\\a.ts", "`a.ts`"]) {
    assert.deepEqual(read(label, ...block), expected, label);
  }
  // Copied file with diff inside
  assert.deepEqual(read("fix.patch:", ...block), [createFile("fix.patch", `${createChange("src/a.ts").join("\n")}\n`)]);
  // Fence says so: any label
  assert.deepEqual(read("fix.patch:", "~~~ Patch", ...createChange("src/a.ts"), "~~~"), expected);
  // "diff" not at start
  assert.deepEqual(read("a.txt:", "``` title=a.diff", "one", "```"), [createFile("a.txt", "one\n")]);
});

test("reads a diff without a fence", () => {
  const change = createChange("a.txt");
  const starts: [string[], { base?: string }][] = [
    [[], {}],
    [["", "diff --git a/a.txt b/a.txt"], {}],
    [["# Submodule: libs/sub"], { base: "libs/sub" }],
    [["# Repository: other", "", "diff --git a/a.txt b/a.txt"], { base: "other" }],
    [["# Staged changes"], {}],
  ];
  for (const [lines, base] of starts) {
    assert.deepEqual(read(...lines, ...change, ""), [createDiff({ ...base, ...both("a.txt") }, changed)]);
  }
  assert.deepEqual(read("Text", ...change), []);

  // Prose and blocks below, then closing fence without opening one
  const file = ["b.txt:", "```text", "one", "```"];
  const expected = [createDiff(both("a.txt"), changed), createFile("b.txt", "one\n")];
  assert.deepEqual(read(...change, "", "Text", "", ...file), expected);
  assert.deepEqual(read(...change, "```", "", ...file), expected);
});

test("starts a new file at each header", () => {
  const ops = readDiff(
    "diff --git a/a.txt b/a.txt",
    "--- a/a.txt",
    "+++ /dev/null",
    ...createChange("b.txt"),
    ...createChange("c.txt"),
    "diff --git a/d.txt b/d.txt",
    "index 1111111..2222222 100644",
    ...createChange("d.txt"),
    "diff --git a/e.txt b/e.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    ...createChange("f.txt")
  );
  const names = ["b.txt", "c.txt", "d.txt", "e.txt", "f.txt"];
  assert.deepEqual(ops, [createDiff({ from: "a.txt" }), ...names.map(name => createDiff(both(name), changed))]);
  assert.deepEqual(readDiff("--- a/a.txt", "+++ /dev/null"), [createDiff({ from: "a.txt" })]);
});

test("reads the names of a changed file", () => {
  // \u00fc as it is: core.quotepath=false
  const escaped = '\u00fc \\"\\\\101\\a\\b\\t\\n\\v\\f\\r';
  const names: [string, string, { from?: string; to?: string }][] = [
    ["a/a.ts", "b/a.ts", both("a.ts")],
    ["data/b/a.ts", "data/b/a.ts", both("data/b/a.ts")],
    ["a/a.ts", "a/a.ts", both("a/a.ts")],
    ["b/a.ts", "b/a.ts", both("b/a.ts")],
    ["a/old.ts", "b/new.ts", { from: "old.ts", to: "new.ts" }],
    ["/dev/null", "b/a.ts", { to: "a.ts" }],
    ["/dev/null", "a.ts", { to: "a.ts" }],
    ["a/a.ts", "/dev/null", { from: "a.ts" }],
    ["a/my file.ts\t", "b/my file.ts\t2026-01-01", both("my file.ts")],
    ['"a/\\303\\274 1.txt"\t', '"b/\\303\\274 1.txt"\t', both("\u00fc 1.txt")],
    [`"a/${escaped}"`, `"b/${escaped}"`, both('\u00fc "\\101\x07\b\t\n\v\f\r')],
  ];
  for (const [from, to, expected] of names) {
    // First line: only for files without other two
    for (const lines of [[], ["diff --git a/x b/x", "index 1111111..2222222 100644"]]) {
      const ops = readDiff(...lines, `--- ${from}`, `+++ ${to}`, "@@ -1 +1 @@", "-old", "+new");
      assert.deepEqual(ops, [createDiff(expected, changed)]);
    }
  }
});

test("reads files without the lines for their names", () => {
  const files: [string[], Op[]][] = [
    [["diff --git a/my file.txt b/my file.txt", "new file mode 100644"], [createDiff({ to: "my file.txt" })]],
    [["diff --git a.txt a.txt", "deleted file mode 100644"], [createDiff({ from: "a.txt" })]],
    [
      ['diff --git "a/\\303\\274.txt" "b/\\303\\274.txt"', "new file mode 100644", "index 0000000..e69de29"],
      [createDiff({ to: "\u00fc.txt" })],
    ],
    // Folders "a" and "b", no prefixes
    [
      ["diff --git a/a/1.txt b/b/1.txt", "similarity index 100%", "rename from a/1.txt", "rename to b/1.txt"],
      [createDiff({ from: "a/1.txt", to: "b/1.txt" })],
    ],
    [
      ["diff --git a/a.txt b/b.txt", 'rename from "\\303\\274"', "rename to b"],
      [createDiff({ from: "\u00fc", to: "b" })],
    ],
    [["diff --git a/a.sh b/a.sh", "old mode 100644", "new mode 100755"], []],
    // Copy: neither changed nor renamed
    [["diff --git a/a.txt b/b.txt", "copy from a.txt", "copy to b.txt"], [NO_NAME]],
  ];
  for (const [lines, expected] of files) {
    assert.deepEqual(readDiff(...lines), expected);
  }
});

test("reads new and deleted files without /dev/null", () => {
  const names = ["--- a/a.txt", "+++ b/a.txt"];
  const added = ["diff --git a/a.txt b/a.txt", "new file mode 100644", ...names, "@@ -0,0 +1 @@", "+new"];
  assert.deepEqual(readDiff(...added), [createDiff({ to: "a.txt" }, { start: 0, lines: ["+new"] })]);
  const deleted = ["diff --git a/a.txt b/a.txt", "deleted file mode 100644", ...names, "@@ -1 +0,0 @@", "-old"];
  assert.deepEqual(readDiff(...deleted), [createDiff({ from: "a.txt" }, { start: 1, lines: ["-old"] })]);
});

test("reports changes without a file name", () => {
  assert.deepEqual(readDiff("@@ -1 +1 @@", "-old", "+new", "@@ -5 +5 @@", "--- a", "+++ b"), [NO_NAME]);
  // Not file above
  const ops = readDiff(...createChange("a.txt"), "# Submodule: sub", "@@ -1 +1 @@", "-old", "+new");
  assert.deepEqual(ops, [createDiff(both("a.txt"), changed), NO_NAME]);
});

test("reports binary files", () => {
  const git = (name: string, ...lines: string[]) => [`diff --git a/${name} b/${name}`, "index 1..2 100644", ...lines];
  const ops = readDiff(
    ...git("my a.png", "Binary files a/my a.png and b/my a.png differ"),
    ...git("b.png", "GIT binary patch", "literal 3", "KcmYdfNCE%>hycU@", "", "literal 0", "HcmV?d00001", ""),
    ...createChange("c.txt"),
    "Binary files a/d.png and /dev/null differ",
    "Binary files /dev/null and b/e.png differ"
  );
  const errors = ["my a.png", "b.png", "d.png", "e.png"].map(name =>
    createError(`${name} is a binary file and cannot be pasted.`)
  );
  assert.deepEqual(ops, [...errors.slice(0, 2), createDiff(both("c.txt"), changed), ...errors.slice(2)]);
});

test("reads the repository above a diff", () => {
  const diff = createChange("a.txt");
  const block = [
    "```diff",
    "# Staged changes",
    ...diff,
    "",
    "",
    "# Submodule: libs/my sub (unstaged)",
    ...diff,
    ...diff,
    "# Repository: other",
    "",
    "diff --git a/a.txt b/a.txt",
    ...diff,
    "```",
  ];
  const bases = [undefined, "libs/my sub", "libs/my sub", "other"];
  const expected = bases.map(base => createDiff({ ...(base && { base }), ...both("a.txt") }, changed));
  // Second block starts without repository again
  assert.deepEqual(read(...block, "", ...block), [...expected, ...expected]);
});

test("reads the first line of a hunk", () => {
  const headers: [string, number?][] = [
    ["@@ -12,7 +14,8 @@ function main() {", 12],
    ["@@ -0,0 +1 @@", 0],
    ["@@ -3 +3,2 @@", 3],
    ["@@ @@"],
    ["@@ ... @@"],
  ];
  for (const [header, start] of headers) {
    const hunk = { ...(start !== undefined && { start }), lines: ["-old", "+new"] };
    assert.deepEqual(readDiff("--- a/a.txt", "+++ b/a.txt", header, "-old", "+new"), [createDiff(both("a.txt"), hunk)]);
  }
});

test("ends a hunk at the next header, not by its counts", () => {
  const lines = [" one", "-old", "+new", " two"];
  const next = [
    ["@@ -20 +20 @@"],
    ["diff --git a/b.txt b/b.txt"],
    ["# Submodule: sub"],
    ["# Repository: other"],
    ["--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@"],
    ["Text", " three", "-four"],
  ];
  for (const count of [1, 3, 9]) {
    for (const end of next) {
      const [op] = readDiff("--- a/a.txt", "+++ b/a.txt", `@@ -1,${count} +1,${count} @@`, ...lines, ...end);
      assert.deepEqual(op.kind === "diff" && op.hunks[0].lines, lines, `${count}: ${end[0]}`);
    }
  }
});

test("keeps changed lines that look like names", () => {
  // Removed "-- old", added "++ new"
  const lines = ["--- old", "+++ new", " select 1;", "--- old", "+++ new", "--- end"];
  for (const next of [[], ["diff --git a/b.sql b/b.sql", "old mode 100644"]]) {
    const ops = readDiff("--- a/a.sql", "+++ b/a.sql", "@@ -1,4 +1,3 @@", ...lines, ...next);
    assert.deepEqual(ops, [createDiff(both("a.sql"), { start: 1, lines })]);
  }
});

test("keeps an empty line only as context", () => {
  const hunks: [string, string[]][] = [
    ["@@ -1,3 +1,3 @@", []],
    ["@@ -1,4 +1,4 @@", [" "]],
    ["@@ -1,5 +1,5 @@", [" ", " "]],
    // Wrong or missing counts
    ["@@ -1,4 +1,3 @@", []],
    ["@@ -1,9 +1,9 @@", []],
    ["@@ @@", []],
  ];
  for (const [header, end] of hunks) {
    const lines = [" one", "", "-old", "+new", "", ""];
    const ops = readDiff("--- a/a.txt", "+++ b/a.txt", header, ...lines, ...createChange("b.txt"));
    const [op] = ops;
    assert.equal(ops.length, 2);
    assert.deepEqual(op.kind === "diff" && op.hunks[0].lines, [" one", " ", "-old", "+new", ...end], header);
  }
  // Omitted count: 1
  for (const [header, line] of [["@@ -1 +1,2 @@", "+new"], ["@@ -1,2 +1 @@", "-old"]]) {
    const ops = readDiff("--- a/a.txt", "+++ b/a.txt", header, line, "");
    assert.deepEqual(ops, [createDiff(both("a.txt"), { start: 1, lines: [line, " "] })]);
  }
});

test("reads which side ends without a newline", () => {
  const mark = "\\ No newline at end of file";
  const hunks: [string[], Hunk][] = [
    [["-old", mark, "+new"], { ...changed, oldNoEol: true }],
    [["-old", "+new", mark], { ...changed, newNoEol: true }],
    [["-old", mark, "+new", mark, ""], { ...changed, oldNoEol: true, newNoEol: true }],
    [["-old", " end", mark], { start: 1, lines: ["-old", " end"], oldNoEol: true, newNoEol: true }],
  ];
  for (const [lines, hunk] of hunks) {
    const ops = readDiff("--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", ...lines);
    assert.deepEqual(ops, [createDiff(both("a.txt"), hunk)]);
  }
});

const LINES = [
  "one", "two", "  three", "-- c", "++ d", "```", "```ts", "~~~~ e ~~~~", "@@ -1 +1 @@", "diff --git a/f b/f",
  "# Submodule: g", "\\ No newline at end of file", "", "", "",
];

let seed = 1;

/**
 * Random number below a limit, the same in every run
 */
function random(limit: number): number {
  seed = seed * 48271 % 2147483647;
  return seed % limit;
}

function createLines(count: number): string[] {
  return Array.from({ length: count }, () => LINES[random(LINES.length)]);
}

/**
 * Old and new text of files by name. Most are small, some are empty, every tenth has 100 lines and several changes.
 */
function createPairs(count: number): Map<string, string[]> {
  const pairs = new Map<string, string[]>();
  while (pairs.size < count) {
    const isLarge = pairs.size % 10 === 0;
    const before = createLines(isLarge ? 100 : random(6));
    const after = [...before];
    for (let i = 0; i < (isLarge ? 5 : 1); i++) {
      after.splice(random(after.length + 1), random(4), ...createLines(random(4)));
    }
    // Every fourth: no final newline
    const texts = [before, after].map(lines => lines.join("\n") + (lines.length > 0 && random(4) > 0 ? "\n" : ""));
    if (texts[0] !== texts[1]) {
      pairs.set(`${pairs.size}.txt`, texts);
    }
  }
  return pairs;
}

/**
 * Diff of all pairs, from a single call of Git
 */
function diffPairs(pairs: Map<string, string[]>): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "copy-to-llm-"));
  try {
    ["a", "b"].forEach((side, index) => {
      fs.mkdirSync(path.join(folder, side));
      pairs.forEach((texts, name) => fs.writeFileSync(path.join(folder, side, name), texts[index]));
    });
    const args = ["-c", "core.autocrlf=false", "diff", "--no-index", "--no-prefix", "a", "b"];
    // User settings change output
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const result = spawnSync("git", args, { cwd: folder, encoding: "utf8", env, maxBuffer: Infinity });
    // 1: differences found
    assert.equal(result.status, 1, result.stderr);
    return result.stdout;
  } finally {
    // Retry: virus scanner can lock new files
    fs.rmSync(folder, { recursive: true, maxRetries: 3 });
  }
}

/**
 * Apply hunks at their stated lines. Throws if the old side is not there.
 */
function apply(text: string, hunks: Hunk[]): string {
  const split = (value: string): string[] => value.match(/.*\n|.+$/g) ?? [];
  const lines = split(text);
  let shift = 0;
  for (const { start = 0, lines: changes, oldNoEol, newNoEol } of hunks) {
    const getSide = (other: string, noEol = false) => {
      const side = changes.filter(line => line[0] !== other).map(line => `${line.slice(1)}\n`).join("");
      return split(noEol ? side.slice(0, -1) : side);
    };
    const before = getSide("+", oldNoEol);
    const after = getSide("-", newNoEol);
    // Empty file: line 0
    const index = Math.max(start - 1, 0) + shift;
    assert.deepEqual(lines.splice(index, before.length, ...after), before);
    shift += after.length - before.length;
  }
  return lines.join("");
}

const VARIANTS: Record<string, (diff: string) => string> = {
  "as it is": diff => diff,
  "with CRLF": diff => diff.replace(/\n/g, "\r\n"),
  "with empty lines between files": diff => diff.replace(/^diff --git /gm, "\n\n$&"),
  "without spaces at line ends": diff => diff.replace(/[ \t]+$/gm, ""),
  "without its first header lines": diff => diff.replace(/^diff --git .+\nindex .+\n/gm, ""),
  "with wrong counts": diff => diff.replace(/^(@@ -\d+)(?:,\d+)?( \+\d+)(?:,\d+)? @@/gm, (_match, from, to) =>
    `${from},${random(9)}${to},${random(9)} @@`
  ),
};

test("reads a diff of Git", async t => {
  const pairs = createPairs(500);
  const original = diffPairs(pairs);
  for (const [name, change] of Object.entries(VARIANTS)) {
    await t.test(name, () => {
      const diff = change(original);
      for (const text of [diff, `Text\n\n\`\`\`diff\n${diff}\`\`\`\n\nText`]) {
        const ops = parse(text);
        assert.equal(ops.length, pairs.size);
        for (const op of ops) {
          assert.ok(op.kind === "diff" && op.to !== undefined && op.from === op.to);
          const [before, after] = pairs.get(op.to) ?? [];
          assert.equal(apply(before, op.hunks), after, op.to);
        }
      }
    });
  }
});

test("returns the content of copied files unchanged", () => {
  const files = Array.from({ length: 500 }, (_, index) =>
    createFile(`src/${index}.md`, `${createLines(random(12)).join("\n")}\n`)
  );
  // Format of "Copy to LLM"
  const text = files.map(op => op.kind === "file" ? `${op.label}:\n${fence(op.content)}\n\n` : "").join("");
  assert.deepEqual(parse(text), files);
});
