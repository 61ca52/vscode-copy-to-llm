/**
 * Reads the answer of an LLM: finds the diffs and files in a text
 */

export interface Hunk {
  // First old line as stated, undefined for "@@ @@"
  start?: number;
  // Each starts with " ", "+" or "-"
  lines: string[];
  // Old side ends without newline
  oldNoEol?: boolean;
  // New side ends without newline
  newNoEol?: boolean;
}

/**
 * Diff of one file, complete content of a file, or reason why a part of the text cannot be pasted
 */
export type Op =
  // base: submodule or repository. No from: new file, no to: deleted, two paths: renamed
  | { kind: "diff"; base?: string; from?: string; to?: string; hunks: Hunk[] }
  // unsure: label can be prose, valid only if file exists
  | { kind: "file"; label: string; unsure?: boolean; content: string }
  | { kind: "error"; message: string };

/**
 * Find all diffs and files in a text, in their order
 */
export function parse(text: string): Op[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  const ops: Op[] = [];
  let i = 0;

  if (startsDiff(lines, 0)) {
    // Copied without its fence: ends at next one
    const end = lines.findIndex(line => readFence(line)?.indent === "");
    i = end < 0 ? lines.length : end;
    ops.push(...readDiff(lines.slice(0, i)));
    // Only opening fence missing: this one closes
    if (end >= 0 && !readFence(lines[end])?.info) {
      i++;
    }
  }

  for (; i < lines.length; i++) {
    const fence = readFence(lines[i]);
    if (!fence) {
      continue;
    }
    const label = readLabel(lines, i);
    // Path above block: only diff of that file, not copied patch
    const file = label?.isPath ? label.text.replace(/^.*[\\/]/, "") : "";
    const isDiff = /^(diff|patch)\b/i.test(fence.info) || startsDiff(lines, i + 1, file);
    const { content, isClosed } = readBlock(lines, i, fence, isDiff);
    if (!isClosed) {
      const name = label ? `block for ${label.text}` : "last block";
      ops.push({ kind: "error", message: `The ${name} has no end. The answer was probably cut off.` });
    } else if (isDiff) {
      ops.push(...readDiff(content));
    } else if (label) {
      ops.push(createFile(label, content));
    }
    // To closing fence or end of text
    i += content.length + 1;
  }
  return ops;
}

/**
 * Check whether a diff starts at index and names a file. Comments such as "# Submodule: libs/sub" can stand above it.
 */
function startsDiff(lines: string[], index: number, file = ""): boolean {
  let first = index;
  while (first < lines.length && /^\s*(#.*)?$/.test(lines[first])) {
    first++;
  }
  const names = lines.slice(first, first + 2).join("\n");
  // Spaces: block in list
  return /^\s*(diff --git |--- .*\n\s*\+\+\+ )/.test(names) && names.includes(file);
}

interface Fence {
  indent: string;
  mark: string;
  // Empty: can close block
  info: string;
}

function readFence(line: string): Fence | undefined {
  const [, indent, mark, info] = /^( {0,3})(`{3,}|~{3,})([^`]*)$/.exec(line) ?? [];
  return mark ? { indent, mark, info: info.trim() } : undefined;
}

/**
 * Read the block whose fence is at start. Without an end, its content is the rest of the text.
 */
function readBlock(
  lines: string[],
  start: number,
  { indent, mark }: Fence,
  isDiff: boolean
): { content: string[]; isClosed: boolean } {
  const rest = lines.slice(start + 1);
  // List: content indented like fence, LLM can forget it
  const isIndented = rest.find(line => line.trim())?.startsWith(indent);
  const indentation = new RegExp(`^ {0,${isIndented ? indent.length : 0}}`);
  const content: string[] = [];
  let inner: string | undefined;
  for (const original of rest) {
    const line = original.replace(indentation, "");
    const fence = readFence(line);
    // Diff: space in front means context
    if (fence?.mark.startsWith(inner ?? mark) && !(isDiff && (fence.indent || fence.info))) {
      if (!inner && !fence.info) {
        return { content, isClosed: true };
      }
      // Inner block: LLM forgot longer outer fence
      inner = fence.info ? inner ?? fence.mark : undefined;
    }
    content.push(line);
  }
  return { content, isClosed: false };
}

interface Label {
  text: string;
  // False: prose with colon at end
  isPath: boolean;
}

// Written by "Copy Selection to LLM"
const SELECTION = /.:\d+-\d+$/;

/**
 * Read the label of the block whose fence is at index: the line above, over at most one empty line
 */
function readLabel(lines: string[], index: number): Label | undefined {
  let text = lines[index - 1]?.trim() || lines[index - 2]?.trim() || "";
  let hasColon = false;
  let previous: string;
  // Loop: marks can be nested, as in **`src/a.ts`:**
  do {
    previous = text;
    hasColon = hasColon || text.endsWith(":");
    text = text
      .replace(/:$/, "")
      .replace(/^(([-*+]|\d+[.)]|#+)\s+)+/, "")
      .replace(/\s#+$/, "")
      .replace(/^(\*+)([^*]+)\1$/, "$2")
      .replace(/^(`+)([^`]+)\1$/, "$2")
      .trim();
  } while (text !== previous);

  const isPath = SELECTION.test(text) || (!/\s/.test(text) && /\/|\.\w+$/.test(text));
  return text && (isPath || hasColon) ? { text, isPath } : undefined;
}

function createFile({ text, isPath }: Label, content: string[]): Op {
  if (SELECTION.test(text)) {
    return { kind: "error", message: `${text} is a selection and cannot be pasted.` };
  }
  return {
    kind: "file",
    label: text,
    ...(!isPath && { unsure: true }),
    content: content.map(line => `${line}\n`).join(""),
  };
}

interface FileDiff {
  base?: string;
  // Lines above first hunk
  header: string;
  hunks: Hunk[];
}

const BINARY = /^(Binary files |GIT binary patch$)/m;

/**
 * Read the lines of a diff, which can have several files
 */
function readDiff(lines: string[]): Op[] {
  const files: FileDiff[] = [];
  let base: string | undefined;
  let file: FileDiff | undefined;
  const addFile = (header: string): FileDiff => {
    const added = { base, header, hunks: [] };
    files.push(added);
    return added;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // " (unstaged)": written by older versions
    const [, repository] = /^# (?:Submodule|Repository): (.+?)(?: \(unstaged\))?$/.exec(line) ?? [];
    if (repository) {
      base = repository;
      file = undefined;
    } else if (line.startsWith("@@")) {
      const start = i + 1;
      while (isHunkLine(lines, i + 1)) {
        i++;
      }
      file = file ?? addFile("");
      file.hunks.push(readHunk(line, lines.slice(start, i + 1)));
    } else if (line.startsWith("diff --git ") || (hasNames(lines, i) && !needsNames(file))) {
      file = addFile(line);
    } else if (file?.hunks.length === 0) {
      file.header += `\n${line}`;
    }
  }
  return files.flatMap(createDiff);
}

/**
 * Check for lines that name a file. An LLM often omits the "diff --git" line above them.
 */
function hasNames(lines: string[], index: number): boolean {
  return isNamePair(lines, index) || lines[index].startsWith("Binary files ");
}

function isNamePair(lines: string[], index: number): boolean {
  return index + 1 < lines.length && lines[index].startsWith("--- ") && lines[index + 1].startsWith("+++ ");
}

/**
 * Check whether the next names belong to the "diff --git" line of a file
 */
function needsNames(file?: FileDiff): boolean {
  return file?.hunks.length === 0 && !/^--- /m.test(file.header) && !BINARY.test(file.header);
}

/**
 * Check whether a line belongs to the hunk above it. The counts of the hunk do not help, an LLM can miscount.
 */
function isHunkLine(lines: string[], index: number): boolean {
  // Removed "-- a" above added "++ b": no names
  const isNextFile = isNamePair(lines, index) && lines[index + 2]?.startsWith("@@");
  return index < lines.length && /^([ +\\-]|$)/.test(lines[index]) && !isNextFile;
}

function readHunk(header: string, body: string[]): Hunk {
  const [, start, oldCount = 1, newCount = 1] = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))?/.exec(header) ?? [];
  const hunk: Hunk = { lines: [] };
  if (start !== undefined) {
    hunk.start = Number(start);
  }

  // Empty lines at end: context only if both counts then match, else separator
  let end = body.length;
  while (body[end - 1] === "") {
    end--;
  }
  // "\" counted on both sides: no context after it
  const count = (mark: string) => body.slice(0, end).filter(line => line[0] !== mark).length;
  const missing = Number(oldCount) - count("+");
  if (missing > 0 && missing <= body.length - end && missing === Number(newCount) - count("-")) {
    end += missing;
  }

  for (const line of body.slice(0, end)) {
    if (!line.startsWith("\\")) {
      // Empty: context without its space
      hunk.lines.push(line || " ");
      continue;
    }
    const mark = hunk.lines[hunk.lines.length - 1]?.[0];
    if (mark !== "+") {
      hunk.oldNoEol = true;
    }
    if (mark !== "-") {
      hunk.newNoEol = true;
    }
  }
  return hunk;
}

/**
 * Create the operation for one file of a diff, none if only its mode changed
 */
function createDiff({ base, header, hunks }: FileDiff): Op[] {
  const names = readNames(header);
  const from = /^new file mode /m.test(header) ? undefined : names[0];
  const to = /^deleted file mode /m.test(header) ? undefined : names[1];
  const name = to ?? from;
  if (name === undefined) {
    return [{ kind: "error", message: "A diff without a file name cannot be pasted." }];
  }
  if (BINARY.test(header)) {
    return [{ kind: "error", message: `${name} is a binary file and cannot be pasted.` }];
  }
  if (from === to && hunks.length === 0) {
    return [];
  }
  return [{
    kind: "diff",
    ...(base !== undefined && { base }),
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
    hunks,
  }];
}

/**
 * Names before and after the change, undefined for a file that does not exist there
 */
function readNames(header: string): (string | undefined)[] {
  const find = (pattern: RegExp) => pattern.exec(header)?.slice(1);
  const pair = find(/^--- (.+)\n\+\+\+ (.+)$/m);
  if (pair) {
    return cleanNames(pair);
  }
  const renamed = find(/^rename from (.+)\nrename to (.+)$/m);
  if (renamed) {
    return renamed.map(unquote);
  }
  // Same path twice, can contain spaces
  const [paths = ""] = find(/^diff --git (.+)$/m) ?? [];
  const middle = Math.floor(paths.length / 2);
  const [from, to] = cleanNames([paths.slice(0, middle), paths.slice(middle + 1)]);
  return from && from === to ? [from, to] : cleanNames(find(/^Binary files (.+) and (.+) differ$/m) ?? []);
}

/**
 * Decode two names as Git writes them. "a/" and "b/" are prefixes only if both are there.
 */
function cleanNames(names: string[]): (string | undefined)[] {
  // Tab: follows names with spaces
  const decoded = names.map(name => unquote(name.split("\t")[0]));
  const isMissing = (name: string) => name === "/dev/null";
  const hasPrefixes = decoded.every((name, i) => isMissing(name) || name.startsWith(["a/", "b/"][i]));
  return decoded.map(name => isMissing(name) ? undefined : name.slice(hasPrefixes ? 2 : 0));
}

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/**
 * Decode a quoted name such as "a/\303\274.txt", in which each number is one byte of UTF-8
 */
function unquote(name: string): string {
  const [, quoted] = /^"(.*)"$/.exec(name) ?? [];
  if (quoted === undefined) {
    return name;
  }
  // latin1: one character per byte
  const bytes = Buffer.from(quoted).toString("latin1").replace(/\\([0-7]{3}|.)/g, (_match, code: string) =>
    code.length > 1 ? String.fromCharCode(parseInt(code, 8)) : ESCAPES[code] ?? code
  );
  return Buffer.from(bytes, "latin1").toString();
}
