/**
 * Applies the hunks of a diff to the text of a file. Finds their place by content, as LLMs often state wrong lines.
 */
import { Hunk } from "./parse";

/**
 * New text, or index of the first hunk without a certain place
 */
export type Applied =
  // moved: hunks not at stated line, present: hunks that text already contained
  | { text: string; moved: number; present: number }
  | { hunk: number; error: "not found" | "ambiguous" | "no context" };

/**
 * Apply all hunks of a file or none. The new text has LF as line ending.
 */
export function applyHunks(text: string, hunks: Hunk[]): Applied {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // Also true for empty text
  let hasEol = lines[lines.length - 1] === "";
  if (hasEol) {
    lines.pop();
  }

  const result: string[] = [];
  // End of previous hunk, like all indexes in text before change
  let next = 0;
  const copyUntil = (end: number) => {
    while (next < end) {
      result.push(lines[next++]);
    }
  };
  // Distance of previous hunk from its stated line
  let offset = 0;
  // Lines that present hunks have added
  let added = 0;
  let moved = 0;
  let present = 0;

  for (const [i, hunk] of hunks.entries()) {
    const oldSide = getSide(hunk, "+");
    const newSide = getSide(hunk, "-");
    // Line 0: only in header of new file
    const expected = hunk.start ? hunk.start - 1 + offset + added : -1;
    const place = (expected >= next && findPlace(lines, oldSide, newSide, expected, expected))
      || findPlace(lines, oldSide, newSide, next, lines.length);
    if (!place || place === "ambiguous") {
      return { hunk: i, error: place || (oldSide.length > 0 ? "not found" : "no context") };
    }

    if (hunk.start) {
      offset += place.index - expected;
      moved += Number(offset !== 0);
    }
    copyUntil(place.index);
    if (place.isPresent) {
      copyUntil(place.index + newSide.length);
      added += newSide.length - oldSide.length;
      present++;
      continue;
    }
    for (const line of hunk.lines) {
      if (line[0] === "+") {
        result.push(line.slice(1));
      } else if (line[0] === "-") {
        next++;
      } else {
        // Not line of hunk: trailing whitespace can differ
        result.push(lines[next++]);
      }
    }
    if (next === lines.length && (hunk.oldNoEol || hunk.newNoEol)) {
      hasEol = !hunk.newNoEol;
    }
  }

  copyUntil(lines.length);
  const joined = result.map(line => `${line}\n`).join("");
  return { text: hasEol ? joined : joined.slice(0, -1), moved, present };
}

/**
 * Lines of a hunk without those that only the other side has
 */
function getSide({ lines }: Hunk, other: "+" | "-"): string[] {
  return lines.filter(line => line[0] !== other).map(line => line.slice(1));
}

interface Place {
  index: number;
  // Text contains new side
  isPresent: boolean;
}

/**
 * Find the only place of a hunk that begins between two lines, undefined if it fits nowhere
 */
function findPlace(
  lines: string[],
  oldSide: string[],
  newSide: string[],
  first: number,
  last: number
): Place | "ambiguous" | undefined {
  for (const isExact of [true, false]) {
    const clean = (line: string) => isExact ? line : line.trimEnd();
    const find = (side: string[]) => {
      // Empty side, hunk without old side: only as whole text
      if ((side.length === 0 || oldSide.length === 0) && side.length !== lines.length) {
        return [];
      }
      const places: number[] = [];
      for (let i = first; i <= Math.min(last, lines.length - side.length); i++) {
        if (side.every((line, k) => clean(line) === clean(lines[i + k]))) {
          places.push(i);
        }
      }
      return places;
    };

    const oldPlaces = find(oldSide);
    const newPlaces = find(newSide);
    // Both sides once: longer one is stronger evidence
    if (oldPlaces.length === 1 && (newPlaces.length !== 1 || oldSide.length >= newSide.length)) {
      return { index: oldPlaces[0], isPresent: false };
    }
    if (oldPlaces.length < 2 && newPlaces.length === 1) {
      return { index: newPlaces[0], isPresent: true };
    }
    if (oldPlaces.length + newPlaces.length > 0) {
      // Git takes nearest place: can be wrong one
      return "ambiguous";
    }
  }
  return undefined;
}
