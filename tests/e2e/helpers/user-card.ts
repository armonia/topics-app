import type { Locator } from "@playwright/test";

/**
 * Opens the menu from the user card, by its face. The middle of the card is
 * where the memory figure falls at some widths, and that one opens Processes.
 */
export const pressUserCard = (card: Locator) => card.click({ position: { x: 16, y: 16 } });
