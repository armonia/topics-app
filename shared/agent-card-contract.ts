/**
 * THE CONTRACT OF A CARD AN AGENT OPENS (card a7ba2d05).
 *
 * A card born from an agent has to carry what lets it finish on its own:
 * context (a description), a place to work (a real board, so a directory), an
 * executable acceptance bar, and where it came from. Today a card that lacks
 * them is NOT refused (outside callers have not been updated yet): it is born
 * flagged, with a system comment saying what is missing, and the same list is
 * shown on the card. The refusal arrives when the callers are updated.
 */

/** How the system comment starts: the key to find it again on the card. */
export const INCOMPLETE_CARD_NOTICE_PREFIX = "Incomplete card:";

