/**
 * Given the index of an opening `/` that starts a regex literal, returns the
 * index just past its closing `/`, or -1 when it is not closed on that line
 * (then it was a division after all). Minds character classes and escapes.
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
