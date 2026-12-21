// A failed land is only retried when the card is delivered again (status
// review). An agent that fixes the branch and then declares "waiting for the
// merge" parks a card nobody will land (card 3f468723, 5 wasted dispatches).
const LAND_WORDS = /\b(merge|land|queue)\b|\bcoda\b|\bmerg/i;

type CommentLike = { author?: string | null; content?: string | null };

/** True when the last system comment is a failed land and the wait reason is about the merge. */
export function isMergeWaitAfterFailedLand(comments: CommentLike[], reason: string): boolean {
  if (!LAND_WORDS.test(reason)) return false;
  const lastSystem = [...comments].reverse().find((c) => c.author === "system");
  return !!lastSystem?.content?.includes("Land NON riuscito");
}

export const MERGE_WAIT_REFUSED =
  "The last land of this card FAILED and nothing has put it back in the merge queue: waiting for the merge would park a card nobody lands. Fix the branch, then deliver it again with update_task(status=\"review\") and a summary: that relaunches the land. Do not call wait_for_condition for this.";
