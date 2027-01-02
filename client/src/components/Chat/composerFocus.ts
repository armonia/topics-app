/**
 * WHO MAY TAKE THE FOCUS when a chat pane becomes the focused one.
 *
 * The pane hands the focus to its composer a moment after it becomes active,
 * so a click on the tab or on the transcript lets a person write at once. The
 * same activation also follows a press on a control INSIDE the pane: Enter on
 * a fold header bubbles to the panel as a click and makes the pane the focused
 * one. The header then holds the focus on purpose, and taking it away sent the
 * next Space (the one that closes the fold) into the textarea.
 *
 * Nor from what the person opened in the meantime. A chat reached by a link gets
 * there on its own time, and gives the focus twice: as it becomes the focused
 * pane, and again when its history turns out empty and the field moves to the
 * middle. A menu, ⌘K or a confirmation opened in between lost its keyboard to the
 * field below it (COMPOSER-FOCUS-01).
 */
import { isTypingSurface } from '../../hooks/useMenuKeyboard';
import { MODAL_SURFACE_SELECTOR } from '../../lib/modalSurface';
import { openPopoverCount } from '../../lib/popoverRegistry';

/** The field the person is writing in: the last thing they did was press in it or type in it. */
let writingIn: EventTarget | null = null;
/** Keys that write or move in a field. Enter and Tab leave it: what they start may take the focus. */
const FIELD_KEY = /^(.|Backspace|Delete|Arrow.*|Home|End|Dead|Process|Unidentified)$/su;
const MODIFIER = /^(Shift|Control|Alt|Meta|CapsLock|AltGraph)$/;

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('pointerdown', (e) => { writingIn = isTypingSurface(e.target) ? e.target : null; }, true);
  document.addEventListener('keydown', (e) => {
    if (MODIFIER.test(e.key)) return;
    const command = e.ctrlKey || e.metaKey;
    const writes = command ? /^[acvxz]$/i.test(e.key) : FIELD_KEY.test(e.key);
    writingIn = writes && isTypingSurface(e.target) ? e.target : null;
  }, true);
}

/** A menu, a popover or a dialog is up: the keyboard is its own, even where the browser left the focus on the
 *  page (WebKit gives none to a clicked button). The fading copy of one just closed does not count. */
function somethingIsOpen(): boolean {
  if (openPopoverCount() > 0) return true;
  return Array.from(document.querySelectorAll(MODAL_SURFACE_SELECTOR))
    .some((node) => node.getClientRects().length > 0 && !node.closest('[data-exit-ghost]'));
}

/** Controls a person puts the focus on to use them, not to write. */
const CONTROL = 'button, a, input, textarea, select, summary, [role="button"], [role="menuitem"], [role="tab"], [role="switch"], [contenteditable="true"]';

/**
 * Whether the composer may take the focus from `active` (what holds it as the
 * pane becomes active): not from a control inside the pane itself, nor from a
 * name being typed: the pane can finish loading while its title is renamed. Nor
 * from any field the person is writing in, nor while something is open.
 */
export function composerMayTakeFocus(active: Element | null, paneRoot: Element | null): boolean {
  if (active?.matches('[data-rename-field]')) return false;
  if ((active && active === writingIn) || somethingIsOpen()) return false;
  if (!active || !paneRoot || !paneRoot.contains(active)) return true;
  return !active.matches(CONTROL);
}

/**
 * A chat opened on a phone does not take the caret by itself (CHAT-FIELD-03):
 * no keyboard comes with a programmatic focus, and the caret alone would hold
 * the card on two rows with nobody writing. A finger on the field does both.
 */
export function phoneWaitsForTheFinger(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px) and (pointer: coarse)').matches;
}
