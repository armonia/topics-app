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
