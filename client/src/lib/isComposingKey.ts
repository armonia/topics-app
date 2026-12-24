/**
 * Does this key belong to an input method (Japanese, Chinese, dead keys)?
 * `isComposing` is not enough: WebKit ends the composition BEFORE the keydown
 * of the Enter that confirms it, and only the key code 229 still says so.
 */
export function isComposingKey(e: { keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean {
  return !!e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229;
}
