import type { Page } from "@playwright/test";
import { wholeAnswer } from "./whole-answer";

/**
 * THE WHOLE CARD OF A REVIEW. In its column a card that asks is four lines and one that goes on is a row
 * (KANBAN-REVIEW-CARD-01, KANBAN-REVIEW-PARTS-01): the whole one, with its measures and last words, is what «Columns:
 * one» draws of a card that goes on. The place is set on the wire; the rest of the card is the server's.
 */
export async function drawWholeReviewCards(page: Page, projectId: string): Promise<void> {
  await page.addInitScript((id) => localStorage.setItem(`topics.board.columns:${id}`, "single"), projectId);
  await page.route(/\/api\/boards\/[^/]+\/tasks(\?|$)/, async (route) => {
    if (route.request().method() !== "GET") { await route.fallback(); return; }
    const res = await wholeAnswer(route);
    if (!res.ok()) { await route.fulfill({ response: res }); return; }
    const body = (await res.json()) as { tasks?: { status: string }[] };
    for (const t of body.tasks ?? []) if (t.status === "review") Object.assign(t, { reviewPlace: { section: "moving", at: { key: "board.review.at.queued" }, lands: true } });
    await route.fulfill({ response: res, json: body });
  });
}
