// A failed land is only retried when the card is delivered again (status
// review). An agent that fixes the branch and then declares "waiting for the
// merge" parks a card nobody will land (card 3f468723, 5 wasted dispatches).
const LAND_WORDS = /\b(merge|land|queue)\b|\bcoda\b|\bmerg/i;

type CommentLike = { author?: string | null; content?: string | null; kind?: string | null };

/**
 * Walks the thread backwards to the last land event or delivery, skipping every
 * other comment (new worktree notes, memory notices, the agent's own waits,
 * dispatch status changes). A failed land is the answer only if no later
 * delivery (a status change into review) or queued land follows it.
 */
export function isMergeWaitAfterFailedLand(comments: CommentLike[], reason: string): boolean {
  if (!LAND_WORDS.test(reason)) return false;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    const text = c.content ?? "";
    if (c.author === "system" && text.includes("Land NON riuscito")) return true;
    if (c.author === "system" && text.includes("Land accodato")) return false;
    if (c.kind === "status" && /(?:→|->)\s*review\b/.test(text)) return false;
  }
  return false;
}

export const MERGE_WAIT_REFUSED =
  "The last land of this card FAILED and nothing has put it back in the merge queue: waiting for the merge would park a card nobody lands. Fix the branch, then deliver it again with update_task(status=\"review\") and a summary: that relaunches the land. Do not call wait_for_condition for this.";
