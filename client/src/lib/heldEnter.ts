/**
 * The rest of a held Enter dies here. The answer closes the dialog, the focus
 * goes back to the button that opened it, and the next repeat would press it.
 */
export function swallowHeldEnter(): void {
  const stop = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && e.repeat) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    off();
  };
  const off = () => {
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('keyup', off, true);
  };
  window.addEventListener('keydown', stop, true);
  window.addEventListener('keyup', off, true);
}
