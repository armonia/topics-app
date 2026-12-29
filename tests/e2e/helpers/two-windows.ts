/**
 * Two pages that act as two windows of the desktop app, with the shell faked:
 * what the page asks of it is recorded, and the test answers as the shell would.
 */
import { expect, type BrowserContext, type Page } from "@playwright/test";
import { join } from "node:path";
import { fakeTauriShell } from "./fake-tauri-shell";

interface Call { cmd: string; args: Record<string, unknown> }
type Shell = Window & { __calls: Call[]; __endDrag?: (outcome: unknown) => void };

export const MAC = { platform: "MacIntel", brand: "macOS" };
export const WINDOWS = { platform: "Win32", brand: "Windows" };

/**
 * An empty page, ready to be a window: the app loads at the first `goto`. For a
 * restart open the new one BEFORE closing the last: Playwright's WebKit, left with
 * no page, now and then fails every request of the next ("internal error").
 *
 * `saved: null` is an app from before the window commands: it rejects them.
 */
export async function openWindow(context: BrowserContext, label: string, saved: Record<string, unknown> | null = {}, system = MAC): Promise<Page> {
  const page = await context.newPage();
  await fakeTauriShell(page, ({ value, system }) => {
    Object.defineProperty(navigator, "platform", { get: () => system.platform });
    // The browser can run on the Windows PC, and says so in both places.
    Object.defineProperty(navigator, "userAgentData", { get: () => ({ platform: system.brand }) });
    const w = window as unknown as Shell;
    w.__calls = [];
    return (cmd: string, args?: unknown) => {
      w.__calls.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
      if (!value && /^window_(spaces_saved|space_forget|show_pane|drag_track|drag_ended)$/.test(cmd)) return Promise.reject(`Command ${cmd} not found`);
      if (cmd === "window_drag_track") return new Promise((done) => { w.__endDrag = done; });
      if (cmd === "window_detach_space") return document.documentElement.dataset.noWindows ? "" : "space-1";
      if (cmd === "window_show_pane" || cmd === "window_focus_label") return !document.documentElement.dataset.noWindows;
      if (cmd === "window_spaces_saved") return value;
      // `data-flies` on the page: "yes", or "never" for a shell that does not answer.
      if (cmd === "window_fly_home") return document.documentElement.dataset.flies === "never" ? new Promise(() => {}) : document.documentElement.dataset.flies === "yes";
      return null;
    };
  }, { value: saved, system }, label);
  return page;
}

export const calls = (page: Page, cmd: string) => page.evaluate((name) => (window as unknown as Shell).__calls.filter((c) => c.cmd === name).map((c) => c.args), cmd);
export const rowOf = (page: Page, name: string) => page.locator('[aria-label="Topics sidebar"]').getByRole("treeitem", { name, exact: true });
/** The tab itself, in the strip of the window. */
export const tabOf = (page: Page, id: string) => page.locator(`[data-pane-id="${id}"]`);

/** Start a real drag of a row and answer it as the shell would. */
export async function dragRow(page: Page, name: string, outcome: Record<string, unknown>, whileAway?: () => Promise<void>) {
  const before = (await calls(page, "window_drag_track")).length;
  const box = (await rowOf(page, name).boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + box.height / 2 + 6, { steps: 4 });
  await expect.poll(async () => (await calls(page, "window_drag_track")).length).toBe(before + 1);
  if (whileAway) {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:drag-away", { detail: { away: true } })));
    await whileAway();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:drag-away", { detail: { away: false } })));
  }
  await page.evaluate((o) => (window as unknown as Shell).__endDrag!(o), outcome);
  await page.mouse.up();
}

export const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `${name}.png`) });
};

/** The window the shell would open for the group just asked for. */
export async function openAsked(context: BrowserContext, main: Page): Promise<{ page: Page; spaceId: string }> {
  await expect.poll(async () => (await calls(main, "window_detach_space")).length).toBeGreaterThan(0);
  const spaceId = String((await calls(main, "window_detach_space")).at(-1)!.space);
  const page = await openWindow(context, "space-1");
  await page.goto(`/?space=${encodeURIComponent(spaceId)}`);
  return { page, spaceId };
}

export const closeAsked = async (main: Page, torn: Page, spaceId: string) => {
  await main.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:space-window-closed", { detail: { spaceId: id } })), spaceId);
  await torn.close();
};
