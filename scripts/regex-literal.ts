/**
 * Finds the end of a regex literal that starts at `start` (the opening slash).
 * Returns the index just past the closing slash, or -1 when the line ends first,
 * which means the slash was a division after all.
 */
export function regexLiteralEnd(src: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < src.length && src[j] !== "\n") {
    if (src[j] === "\\") {
      j += 2;
      continue;
    }
    if (src[j] === "[") inClass = true;
    else if (src[j] === "]") inClass = false;
    else if (src[j] === "/" && !inClass) return j + 1;
    j++;
  }
  return -1;
}
