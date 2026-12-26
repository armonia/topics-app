/** What the specs of the one field share: the fixtures of its history, a pasted picture, the messages that leave. */
import type { Locator, Page } from "@playwright/test";

export const TAB_GUIDE = { id: "browser:arc-tab-guide", url: "https://example.com/guide", title: "Example Guide" };
export const TAB_DOCS = { id: "browser:arc-tab-docs", url: "https://docs.arc.test/x", title: "Arc Docs" };

interface FixtureSnapshot {
  sites: { host: string; url: string; title: string; favicon: string; visits: number; lastVisit: number }[];
  pages: { url: string; title: string; favicon: string; at: number }[];
}

export function fixtureSnapshot(): FixtureSnapshot {
  const now = Date.now();
  return {
    sites: [
      // Excluded from the top list by the tabs rule: its url is an open tab.
      { host: "example.com", url: TAB_GUIDE.url, title: "Example Guide", favicon: "", visits: 9, lastVisit: now - 2000 },
      { host: "example.net", url: "https://example.net/", title: "Example Net", favicon: "", visits: 5, lastVisit: now - 1000 },
      { host: "other.test", url: "https://other.test/", title: "Other", favicon: "", visits: 1, lastVisit: now - 3_600_000 },
    ],
    pages: [
      // The dedupe witness: the same url as an open tab, shown once, in tabs.
      { url: TAB_GUIDE.url, title: "Example Guide", favicon: "", at: now - 1000 },
      { url: "https://example.org/news", title: "Example News", favicon: "", at: now - 2000 },
      { url: "https://unrelated.test/x", title: "Unrelated", favicon: "", at: now - 3000 },
    ],
  };
}

/** A one-pixel picture, pasted in the field. */
export const pastePicture = (input: Locator) => input.evaluate((el) => {
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([png], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });

/** Every message that leaves for a chat, answered so no provider is called. */
export async function recordChat(page: Page): Promise<{ sent: string[] }> {
  const out = { sent: [] as string[] };
  await page.route("**/api/chat", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    out.sent.push(route.request().postData() ?? "");
    // Never answered: the turn stays in flight, as it does with an engine.
  });
  return out;
}

/**
 * Counts, at EVERY frame from here on, the tabs of the project window and the
 * rows of the column. The answer that creates the object is held back while
 * its announcement goes through: the order that drew both for a moment.
 */
export async function watchEveryFrame(page: Page): Promise<() => Promise<{ tabs: number[]; rows: number[]; terminalNames: string[] }>> {
  for (const url of ["**/api/topics", "**/api/terminal/sessions"]) {
    await page.route(url, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      const response = await route.fetch();
      await new Promise((r) => setTimeout(r, 600));
      await route.fulfill({ response });
    });
  }
  await page.evaluate(() => {
    const seen = { tabs: new Set<number>(), rows: new Set<number>(), names: new Set<string>(), frames: 0 };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const look = () => {
      seen.frames += 1;
      seen.tabs.add(document.querySelectorAll('[data-testid="project-window"] [data-testid^="pane-tab-"][data-pane-id]').length);
      seen.rows.add(document.querySelectorAll("[data-row-name]").length);
      const terminal = document.querySelector('[data-testid="project-window"] [data-testid^="pane-tab-terminal:"]');
      if (terminal) seen.names.add(terminal.textContent?.trim() ?? "");
      requestAnimationFrame(look);
    };
    look();
  });
  return () => page.evaluate(() => {
    const { tabs, rows, names } = (window as unknown as { __seen: { tabs: Set<number>; rows: Set<number>; names: Set<string> } }).__seen;
    return { tabs: [...tabs], rows: [...rows], terminalNames: [...names] };
  });
}

/**
 * The app reads the list of the chats a second time, a moment after the first
 * frames: here that reading starts once a chat is made on the server, and lands
 * before the answer to its request (held 600 ms by `watchEveryFrame`).
 */
export async function readListWhileMaking(page: Page): Promise<{ reads: () => number; landed: () => boolean }> {
  let making = () => {};
  const made = new Promise<void>((resolve) => { making = resolve; });
  let reads = 0;
  let landed = false;
  await page.route((url) => url.pathname === "/api/topics" && !url.search, async (route) => {
    if (route.request().method() !== "GET" || ++reads !== 2) return route.fallback();
    await made;
    await new Promise((r) => setTimeout(r, 150));
    const response = await route.fetch();
    landed = true;
    await route.fulfill({ response });
  });
  page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/topics") making(); });
  return { reads: () => reads, landed: () => landed };
}
