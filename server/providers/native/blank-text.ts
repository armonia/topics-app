// The API rejects text blocks that are "whitespace" by Python isspace()
// semantics, which includes U+001C..U+001F and other control characters that
// String.prototype.trim() keeps. One helper so every filter agrees with it.
const INVISIBLE = /[\p{White_Space}\p{Cc}\p{Cf}]/gu;

export function isBlankForApi(text: string): boolean {
  return text.replace(INVISIBLE, "") === "";
}
