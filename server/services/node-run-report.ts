/** What a node says of a run (`GET /api/nodes/runs/:id`), as the client of `node-client.ts` hands it over. */
import type { OpenQuestion } from "../../shared/open-questions";

export interface NodeRunComment {
  id: string;
  author: string;
  content: string;
  kind: string;
  createdAt: string;
  /** Absolute paths on the NODE's own disk. Fetched back by `fetchMedia`, one at a time. */
  media?: string[];
}

export interface NodeRunReport {
  status: string;
  dispatchState: string | null;
  dispatchError: string | null;
  comments: NodeRunComment[];
  deliveryBranch: string | null;
  deliveryCommit: string | null;
  baseSha: string | null;
  stat: unknown;
  /**
   * Why a run in review brings no branch (error, silence, refused origin), or what a `waiting`
   * one waits for, in words for the card. Only the Claude cloud sends it.
   */
  reason?: string | null;
  waitMinutes?: number | null; // the Claude cloud only: how long the declared wait asks for
  /** The Claude cloud only: the login that launched this session (a weekly limit belongs to it). */
  account?: string | null;
  /**
   * The run's card was ARCHIVED on the node (its board DELETE archives the subtree and
   * leaves the status alone, so an archived run still reports `in_progress`). Without this
   * bit a reattach after a restart follows a card nobody will ever move again. An older
   * node, or the Claude cloud, does not send it: absent reads as "not archived", which is
   * what every caller assumed before.
   */
  archived?: boolean;
  requires?: string[] | null; // the node card's declared needs, absent from an older node
  /**
   * What the run has spent on the node so far, absolute (a floor, like the local
   * counters). An older node does not send it: absent reads as "unknown".
   */
  usage?: { tokens: number; cacheReadTokens: number; costCents: number } | null;
  /** What the run's agent asks while it works; absent from an older node. */
  questions?: OpenQuestion[];
  aliveAt?: number | null; // last sign of life, ms (`node-run-liveness.ts`, or the last cloud event); absent from an older node
}
