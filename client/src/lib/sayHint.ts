/** Shows a line beside an element with the app's one hint (`Shared/TooltipDelegate.tsx`), over the page and moving nothing. */
export const SAY_HINT = 'app-say-hint';

export function sayHint(anchor: Element, text: string): void {
  document.dispatchEvent(new CustomEvent(SAY_HINT, { detail: { anchor, text } }));
}
