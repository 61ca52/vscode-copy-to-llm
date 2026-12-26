/**
 * Applies short hunks for each rule, then the diffs that Git creates for random files
 */
import { strict as assert } from "assert";
import { spawnSync } from "child_process";
import * as fs from "fs";
import { test } from "node:test";
import * as os from "os";
import * as path from "path";
import { Applied, applyHunks } from "../apply";
import { Hunk, parse } from "../parse";

const at = (start: number, ...lines: string[]): Hunk => ({ start, lines });
const anywhere = (...lines: string[]): Hunk => ({ lines });
const applied = (text: string, moved = 0, present = 0): Applied => ({ text, moved, present });

const NOT_FOUND: Applied = { hunk: 0, error: "not found" };
const AMBIGUOUS: Applied = { hunk: 0, error: "ambiguous" };
const NO_CONTEXT: Applied = { hunk: 0, error: "no context" };

test("applies hunks at their stated lines", () => {
  const text = "a\n1\na\n2\na\n3\n";
  // Line 3 of old text, not of result
  const hunks = [at(1, "-a", "+b", "+c"), at(3, "-a")];
  assert.deepEqual(applyHunks(text, hunks), applied("b\nc\n1\n2\na\n3\n"));
  assert.deepEqual(applyHunks(text, []), applied(text));
});

test("skips a hunk that is present at its stated line", () => {
  // Only new side fits
  assert.deepEqual(applyHunks("1\nb\n1\na\n", [at(1, " 1", "-a", "+b")]), applied("1\nb\n1\na\n", 0, 1));
  // Both fit, new one longer
  assert.deepEqual(applyHunks("1\nb\n", [at(1, " 1", "+b")]), applied("1\nb\n", 0, 1));
  // Both fit, old one longer
  assert.deepEqual(applyHunks("a\na\n", [at(1, " a", "-a")]), applied("a\n"));
});

test("changes nothing when a diff is applied again", () => {
  const text = "1\na\n2\n1\na\n2\n1\na\n2\n";
  const result = "1\nx\na\n2\n1\nb\n2\n1\na\n2\n";
  const hunks = [at(1, " 1", "+x", " a"), at(4, " 1", "-a", "+b", " 2")];
  assert.deepEqual(applyHunks(text, hunks), applied(result));
  assert.deepEqual(applyHunks(result, hunks), applied(result, 0, 2));
});

test("finds a hunk at another line", () => {
  const change = ["-a", "+b"];
  assert.deepEqual(applyHunks("1\na\n2\n", [at(3, ...change)]), applied("1\nb\n2\n", 1));
  assert.deepEqual(applyHunks("1\nb\n2\n", [at(3, " 1", ...change)]), applied("1\nb\n2\n", 1, 1));
  // No line stated
  for (const hunk of [anywhere(...change), at(0, ...change)]) {
    assert.deepEqual(applyHunks("1\na\n2\n", [hunk]), applied("1\nb\n2\n"));
  }
});

test("expects a hunk as far from its line as the one before", () => {
  const text = "0\n0\n1\na\n2\na\n3\na\n";
  const first = at(1, " 1", "-a", "+b");
  assert.deepEqual(applyHunks(text, [first, at(4, "-a", "+c")]), applied("0\n0\n1\nb\n2\nc\n3\na\n", 2));
  // Only first line wrong
  const hunks = [first, at(5, "-2"), at(8, "-a")];
  assert.deepEqual(applyHunks(text, hunks), applied("0\n0\n1\nb\na\n3\n", 1));
});

test("chooses between old and new side", () => {
  const cases: [string, string[], Applied][] = [
    // Old one once, new one several times
    ["1\na\n2\n1\na\n2\n1\n2\n", [" 1", "+a", " 2"], applied("1\na\n2\n1\na\n2\n1\na\n2\n")],
    // Only new one
    ["0\n1\nb\n", [" 1", "-a", "+b"], applied("0\n1\nb\n", 0, 1)],
    // Both once: longer one, old one if equal
    ["1\na\n2\n1\n2\n", [" 1", "+a", " 2"], applied("1\na\n2\n1\n2\n", 0, 1)],
    ["1\n2\n1\na\n2\n", [" 1", "-a", " 2"], applied("1\n2\n1\n2\n")],
    ["1\nb\n1\na\n", [" 1", "-a", "+b"], applied("1\nb\n1\nb\n")],
  ];
  for (const [text, lines, expected] of cases) {
    assert.deepEqual(applyHunks(text, [anywhere(...lines)]), expected, text);
  }
});

test("refuses hunks without a certain place", () => {
  const cases: [string, Hunk[], Applied][] = [
    // Not nearest one
    ["1\na\n2\n3\n4\na\n", [at(3, "-a", "+b")], AMBIGUOUS],
    // Line 0: not first line
    ["a\n1\na\n", [at(0, "-a", "+b")], AMBIGUOUS],
    // Only new side, several times
    ["1\nb\n1\nb\n", [anywhere(" 1", "-a", "+b")], AMBIGUOUS],
    // Old side several times, new one once
    ["1\na\n2\n1\n2\n1\n2\n", [anywhere(" 1", "+a", " 2")], AMBIGUOUS],
    ["1\n", [at(1, "-a", "+b")], NOT_FOUND],
    ["", [at(1, "-a", "+b")], NOT_FOUND],
    // All or nothing
    ["a\n1\n", [at(1, "-a", "+b"), at(2, "-2")], { hunk: 1, error: "not found" }],
  ];
  for (const [text, hunks, expected] of cases) {
    assert.deepEqual(applyHunks(text, hunks), expected, text);
  }
});

test("begins a hunk after the end of the one before", () => {
  assert.deepEqual(applyHunks("a\nb\n", [at(2, "-b"), at(1, "-a")]), { hunk: 1, error: "not found" });
  // Line 2 belongs to first hunk
  assert.deepEqual(applyHunks("a\nb\nb\n", [at(1, "-a", " b"), at(2, "-b")]), applied("b\n", 1));
  // First hunk present: ends after new side
  assert.deepEqual(applyHunks("1\nb\nb\n", [at(1, " 1", "+b"), anywhere("-b")]), applied("1\nb\n", 0, 1));
});

test("applies a hunk without an old side only to an empty text", () => {
  const lines = ["+a", "+b"];
  for (const hunk of [at(0, ...lines), at(1, ...lines), anywhere(...lines)]) {
    assert.deepEqual(applyHunks("", [hunk]), applied("a\nb\n"));
    assert.deepEqual(applyHunks("a\nb\n", [hunk]), applied("a\nb\n", 0, 1));
    for (const text of ["\n", "a\n", "a\nb\nc\n", "c\na\nb\n", "a\nb\na\nb\n"]) {
      assert.deepEqual(applyHunks(text, [hunk]), NO_CONTEXT, text);
    }
  }
});

test("finds an empty new side only in an empty text", () => {
  const hunk = at(1, "-a", "-b");
  assert.deepEqual(applyHunks("a\nb\n", [hunk]), applied(""));
  assert.deepEqual(applyHunks("", [hunk]), applied("", 0, 1));
  assert.deepEqual(applyHunks("c\n", [hunk]), NOT_FOUND);
});

test("ignores trailing whitespace only if nothing fits exactly", () => {
  const change = ["-a", "+b"];
  const cases: [string, Hunk, Applied][] = [
    // Context stays as in text
    ["1 \na\t\n2\n", at(1, " 1", "-a", "+b", " 2  "), applied("1 \nb\n2\n")],
    ["1 \nb\t\n", at(1, " 1", "-a", "+b"), applied("1 \nb\t\n", 0, 1)],
    // Only whitespace changed
    ["a \n", at(1, "-a ", "+a"), applied("a\n")],
    ["a\n", at(1, "-a ", "+a"), applied("a\n", 0, 1)],
    ["a\t\n", at(1, "-a ", "+a"), applied("a\n")],
    // Stated line before exact one elsewhere
    ["a \na\n", at(1, ...change), applied("b\na\n")],
    ["a \na\n", anywhere(...change), applied("a \nb\n")],
    ["a \na\t\n", anywhere(...change), AMBIGUOUS],
    ["  a\n", at(1, ...change), NOT_FOUND],
  ];
  for (const [text, hunk, expected] of cases) {
    assert.deepEqual(applyHunks(text, [hunk]), expected, JSON.stringify(text));
  }
});

test("returns LF for CRLF", () => {
  assert.deepEqual(applyHunks("1\r\na\r\n\r\n2", [at(2, "-a", "+b")]), applied("1\nb\n\n2"));
  assert.deepEqual(applyHunks("1\r2\r\n", []), applied("1\r2\n"));
});

test("changes the final newline only as the hunk says", () => {
  const change = at(1, "-a", "+b");
  const same = at(1, "-a", "+a");
  const oldNoEol = true;
  const newNoEol = true;
  const cases: [string, Hunk, string][] = [
    ["a", change, "b"],
    ["a\n", change, "b\n"],
    ["a\n", { ...change, newNoEol }, "b"],
    ["a", { ...change, oldNoEol }, "b\n"],
    ["a", { ...change, oldNoEol, newNoEol }, "b"],
    ["a\n", { ...change, oldNoEol, newNoEol }, "b"],
    // Only newline changed
    ["a\n", { ...same, newNoEol }, "a"],
    ["a", { ...same, oldNoEol }, "a\n"],
    // Not at end
    ["a\n1\n", { ...change, newNoEol }, "b\n1\n"],
    ["a\n1", { ...change, oldNoEol }, "b\n1"],
    // Empty text before or after
    ["", { ...at(0, "+a"), newNoEol }, "a"],
    ["a", { ...at(1, "-a"), oldNoEol }, ""],
    ["a", at(1, "-a"), ""],
  ];
  for (const [text, hunk, expected] of cases) {
    assert.deepEqual(applyHunks(text, [hunk]), applied(expected), JSON.stringify([text, hunk]));
  }
});

const LINES = ["{", "}", "", "  a();", "  b();", "  return;"];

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
 * Old and new text of files by name. Most are small, some are empty, every fifth has 100 lines and several changes.
 */
function createPairs(count: number): Map<string, string[]> {
  const pairs = new Map<string, string[]>();
  while (pairs.size < count) {
    const isLarge = pairs.size % 5 === 0;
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

const TOP = Array.from({ length: 20 }, (_, i) => `top ${i}\n`).join("");

interface Variant {
  // Files that can be refused, at most
  maxAmbiguous: number;
  // Text, hunks, expected text or error, moved hunks
  create: (before: string, after: string, hunks: Hunk[]) => [string, Hunk[], string | Applied, number];
}

const VARIANTS: Record<string, Variant> = {
  "as it is": {
    maxAmbiguous: 0,
    create: (before, after, hunks) => [before, hunks, after, 0],
  },
  "without line numbers": {
    maxAmbiguous: 6,
    create: (before, after, hunks) => [before, hunks.map(hunk => ({ ...hunk, start: undefined })), after, 0],
  },
  "below 20 new lines": {
    maxAmbiguous: 6,
    create: (before, after, hunks) => [TOP + before, hunks, before ? TOP + after : NO_CONTEXT, hunks.length],
  },
  "to the new text": {
    maxAmbiguous: 0,
    create: (_before, after, hunks) => [after, hunks, after, 0],
  },
};

test("applies the diffs of Git or refuses them", async t => {
  const pairs = createPairs(600);
  const ops = parse(diffPairs(pairs));
  assert.equal(ops.length, pairs.size);
  for (const [name, { maxAmbiguous, create }] of Object.entries(VARIANTS)) {
    await t.test(name, () => {
      let ambiguous = 0;
      for (const op of ops) {
        assert.ok(op.kind === "diff" && op.to !== undefined);
        const [before, after] = pairs.get(op.to) ?? [];
        const [text, hunks, expected, moved] = create(before, after, op.hunks);
        const result = applyHunks(text, hunks);
        if ("text" in result) {
          assert.deepEqual([result.text, result.moved], [expected, moved], op.to);
        } else if (result.error === "ambiguous") {
          ambiguous++;
        } else {
          assert.deepEqual(result, expected, op.to);
        }
      }
      assert.ok(ambiguous <= maxAmbiguous, `${ambiguous} ambiguous`);
    });
  }
});
