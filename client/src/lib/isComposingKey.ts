interface ComposingEvent { isComposing?: boolean; keyCode?: number }

/**
 * Does this key belong to an input method (Japanese, Chinese, dead keys)?
 * `isComposing` is not enough: WebKit ends the composition BEFORE the keydown
 * of the Enter that confirms it, and only the key code 229 still says so.
 */
export function isComposingKey(e: ComposingEvent & { nativeEvent?: ComposingEvent }): boolean {
  const of = (k: ComposingEvent | undefined) => !!k?.isComposing || k?.keyCode === 229;
  return of(e) || of(e.nativeEvent);
}
