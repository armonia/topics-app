/**
 * What holds a card, read from whichever of the two drawings the server allows:
 * the chain when the answer carries it (`blockers`, `blocking`, the Rust
 * server), the single chips when it does not (the Bun server).
 */
import type { Locator } from "@playwright/test";

const openLinks = (scope: Locator, side: "before" | "after") => scope.getByTestId(`card-chain-${side}`).locator("button:not([data-done])");

/** The open blocker the card (or the drawer) names. Gone once nothing holds it. */
export const blockedBy = (card: Locator): Locator => card.getByTestId("card-blocked-by").or(openLinks(card, "before"));

/** The same in the open card. */
export const drawerBlockedBy = (drawer: Locator): Locator => drawer.getByTestId("task-blocked-by-chip").or(openLinks(drawer, "before"));

/** How many open cards wait for this one. */
export async function waiterCount(card: Locator): Promise<number> {
  const chip = card.getByTestId("card-waiting-on-this");
  return (await chip.count()) ? Number.parseInt(await chip.innerText(), 10) : openLinks(card, "after").count();
}
