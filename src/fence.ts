/**
 * Code block with a fence that content cannot close
 */
export function fence(content: string, info = ""): string {
  let longest = 0;
  // Loop: Math.max(...runs) exceeds call stack on large files
  for (const run of content.matchAll(/`+/g)) {
    longest = Math.max(longest, run[0].length);
  }
  const mark = "`".repeat(Math.max(3, longest + 1));
  return `${mark}${info}\n${content}${content.endsWith("\n") ? "" : "\n"}${mark}`;
}
