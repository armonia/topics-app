/**
 * On the phone the column covers what a link opens: the opening announces this,
 * and the window closes the column (`hooks/useRevealLinked`). Only the FIRST
 * opening of a link says it. The boot repeats a link on every hydrate wave, and
 * a repeat that closed the column would take it away under the finger.
 */
export const REVEAL_LINKED_EVENT = 'topics:reveal-linked';
