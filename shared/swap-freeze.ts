/**
 * THE ONE SHAPE AND THE FIVE NUMBERS OF THE SWAP FREEZE, shared by the server
 * that decides it and the client that draws the frost.
 *
 * WHAT A SIGSTOP BUYS, said once. It gives NO memory back - that is why the
 * memory freeze of `shared/machine-budget.ts` was withdrawn and why
 * `proposal.md` lists "a brake that freezes the agents" as a non-goal. What it
 * does buy is that a stopped tree touches no page: its pages age out once and
 * are then left alone, so it stops evicting everybody else's working set. That
 * is a hypothesis about this machine and not a fact, so every freeze measures
 * its own effect and one that shows none is undone (`no effect`, below).
 *
 * WHY THE FLOOR IS 0.5 GB. It is not tuned to the 15/09 incident, whose command
 * size was never measured (the "658 MB" of that evening was the whole pane tree,
 * the `claude` CLI included, and the CLI alone held 343 MB). It is the line
 * under which freezing frees nothing worth the cost: measured in CI on
 * 16/09/2026 (T0 probe, macOS runner) ONE headless WebKit page running a WebGL
 * loop weighs 0.057 GB of command tree plus 0.383 GB of WebKit XPC services =
 * 0.44 GB, and stays under the floor on purpose. The battery of 15/09 drove
 * several pages at once. Whether real agent trees on this Mac ever reach the
 * floor is reported by E0 of the bar, not guessed here.
 */

/** One frozen tree, as every surface of the client draws it. */
export interface SwapFreezeView {
  /** `treeId`: stable for the life of the freeze, and the seed of the frost. */
  id: string;
  sessionKey: string;
  topicId: string | null;
  /** PTY session id when the tree hangs off a pane; `null` for a chat. */
  terminalId: string | null;
  /** The card this session works on, when there is one. */
  taskId: string | null;
  /** The root's command, shortened for a label. */
  command: string;
  footprintGB: number;
  pagesReadBackPerS: number | null;
  debtGBPerMin: number | null;
  frozenAt: number;
  /** `frozenAt + FREEZE_MAX_MS`: the latest a thaw can come. */
  thawBy: number;
  /** Which of the two freezes this tree is allowed this is. */
  n: number;
}

/**
 * Ten minutes, the same wall a gate slot fails open at (`scripts/gate-slot.ts`):
 * what a frozen tree holds - a slot, a `git index.lock`, an open transaction,
 * an agent's turn waiting on `BashOutput` - is bounded by this and by nothing
 * else.
 */
export const FREEZE_MAX_MS = 600_000;

