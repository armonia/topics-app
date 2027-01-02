/**
 * Where «For you» was left, for as long as the window: «All cards» is one click away, and the way back finds the same
 * request open and the list at the same point.
 */
export interface ForYouPlace {
  chosen: string | null;
  /** Put off with «Later»: at the foot of the list, the latest last. */
  later: readonly string[];
  /** The closed rows under the list that were opened. */
  open: ReadonlySet<string>;
  /** How far down the list was read. */
  top: number;
}

const places = new Map<string, ForYouPlace>();

export function forYouPlace(boardId: string): ForYouPlace {
  let place = places.get(boardId);
  if (!place) places.set(boardId, (place = { chosen: null, later: [], open: new Set(), top: 0 }));
  return place;
}
