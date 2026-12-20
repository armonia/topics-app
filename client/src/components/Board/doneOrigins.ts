/**
 * The origin chips of a board whose closed cards are not all on the wire.
 *
 * The capped read (`useBoardFeed`) carries the newest closed cards and, with
 * `doneOrigins`, the closed cards of the board grouped by origin (server:
 * `TaskService.doneOrigins`). The chips are counted on the cards that are not
 * closed plus those groups: the same numbers as on the complete list, because
 * the groups hold EVERY closed card, the rows on the wire included.
 *
 * Closed cards never wait on a person, so the «Needs you» count needs none.
 */
import type { BoardTask, DoneOrigin } from '../../lib/board';
import { channelPath, channelTree, countOwners, type ChannelNode, type OwnerKey, type OwnerTask } from './cardOrigin';

export interface ChipCounts {
  owners: Array<{ key: OwnerKey; count: number }>;
  tree: ChannelNode[];
  noChannel: number;
}

type Weighted = (OwnerTask & Pick<BoardTask, 'channel'>) & { count?: number };
const weightOf = (t: Weighted) => t.count ?? 1;

/** `open`: the cards the chips count one by one; `groups`: closed cards, each group standing for `count` of them. */
export function chipCounts(open: readonly Weighted[], groups: readonly DoneOrigin[], personName: string | null): ChipCounts {
  const all: Weighted[] = [...open, ...groups];
  return {
    owners: countOwners(all, personName, weightOf),
    tree: channelTree(all, weightOf),
    noChannel: all.filter((t) => !channelPath(t)).reduce((n, t) => n + weightOf(t), 0),
  };
}
