/** Strictest first: a higher rank asks the agent for less. An unknown mode ranks loosest. */
export const CLAUDE_MODE_RANK = ["plan", "default", "acceptEdits", "auto", "bypassPermissions"];
export const CODEX_MODE_RANK = ["auto", "full-access"];

export function modeRank(order: string[], mode: string | undefined): number {
  const i = mode ? order.indexOf(mode) : -1;
  return i < 0 ? order.length : i;
}

/** Is `now` a looser Claude Code permission mode than `was`? */
export function claudeModeLoosens(was: string, now: string): boolean {
  return modeRank(CLAUDE_MODE_RANK, now) > modeRank(CLAUDE_MODE_RANK, was);
}
