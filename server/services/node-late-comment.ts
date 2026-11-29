/**
 * node-late-comment.ts — a person's comment written after a node run's brief was cut.
 *
 * The brief is the thread at the moment the run was created, and the node has no road
 * to take a later comment into a live run. The lane cancels such a run and requeues
 * the card, so the new run's brief carries the comment.
 */

export const NODE_COMMENT_NOTE = "Il tuo commento è arrivato alla corsa nuova";

/** True when a person (not the system, the dispatcher, an agent or a service row) wrote after `briefedAt`. */
export function hasLatePersonComment(
  comments: ReadonlyArray<{ author: string; kind?: string; createdAt: string }>,
  briefedAt: string,
  isAgent: (author: string) => boolean,
): boolean {
  const cut = Date.parse(briefedAt);
  return comments.some((c) =>
    (c.kind ?? "comment") === "comment" && c.author !== "system" && c.author !== "dispatcher"
    && !isAgent(c.author) && Date.parse(c.createdAt) > cut);
}
