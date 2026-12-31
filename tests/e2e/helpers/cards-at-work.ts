import type { Page } from "@playwright/test";
import { fetchWhole } from "./whole-answer";

/**
 * Cards made «in progress» by a test have no agent on them, and a card nobody is
 * on does not count as at work (`cardStanding`). Here the feed says one is, as
 * the server would write it: a bound agent with no live turn is taken off by the
 * dispatcher in the middle of a test.
 */
export async function agentsOnCardsInProgress(page: Page): Promise<void> {
  await page.route((url) => url.pathname === "/api/all-boards/tasks", async (route) => {
    const res = await fetchWhole(route);
    const body = (await res.json()) as { tasks: { status: string; dispatchState?: string | null }[] };
    body.tasks = body.tasks.map((t) => (t.status === "in_progress" && !t.dispatchState ? { ...t, dispatchState: "working" } : t));
    await route.fulfill({ response: res, json: body });
  });
}
