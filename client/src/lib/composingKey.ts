/**
 * Is this key for the input method, and not for the field? With Japanese, or an
 * accent picked from a list, Enter chooses the character and Escape drops it.
 * WebKit, the engine of the desktop app, ends the composition before the key: the
 * flag is already off there, and only the legacy code 229 still tells.
 */
export const isComposingKey = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;
