/** Height of the pinned line; under a finger its buttons need 44 px. */
export const PROMPT_LINE_PX = 28;
export const PROMPT_LINE_TOUCH_PX = 44;
/** Air between the line and the message a jump lands on. */
const LANDING_GAP_PX = 8;

export function promptLineHeight(isMobile: boolean): number {
  return isMobile ? PROMPT_LINE_TOUCH_PX : PROMPT_LINE_PX;
}

/** Below the free top of the pane, where a row is no longer under the line. */
export function promptEdge(isMobile: boolean): number {
  return promptLineHeight(isMobile) + LANDING_GAP_PX;
}

/** Where the pinned line sits in the pane: the transcript starts above it when it runs under the title bar. */
export function promptLineTop(list: HTMLElement | null): number {
  return Math.max(0, list?.offsetTop ?? 0);
}

/** How far the transcript rises above the line, under the title bar: 0 when something sits above the chat. */
export function promptLineRise(list: HTMLElement | null): number {
  return promptLineTop(list) - (list?.offsetTop ?? 0);
}

/** Px from the scroller's top at which a jump puts a prompt: clear of the title bar and of the line. */
export function promptLandingOffset(list: HTMLElement | null, isMobile: boolean): number {
  return promptLineRise(list) + promptEdge(isMobile);
}
