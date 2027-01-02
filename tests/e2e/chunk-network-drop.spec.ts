/**
 * A PART OF THE APP THAT DOES NOT ARRIVE BECAUSE OF THE NETWORK IS ASKED FOR
 * AGAIN: the wifi passes to mobile data while the chat's chunk is on its way,
 * and the chat opens as if nothing had happened. Only a network that stays away
 * puts a page up, and it says so; a chunk the server no longer has is an old
 * build, said at once.
 *
 * @covers BUNDLE-TOAST-02, BUNDLE-TOAST-03
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route, type WebSocketRoute } from "@playwright/test";
import { exportsOf } from "../../client/src/lib/freshModule";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

/** The chat's chunk, under its own URL and under the retries' (`?retry=`). */
const CHAT_CHUNK = /\/assets\/ChatPane-[^/?]*\.js(\?.*)?$/;
const ANY_CHUNK = /\/assets\/[^/?]*\.js(\?.*)?$/;
const OFFLINE = "Connessione assente";
const STALE = "Nuova versione disponibile";

let topicId = "";
test.beforeAll(async ({ request }) => { topicId = (await createTopic(request, "Ricette d'inverno")).id; });
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId).catch(() => {}); });

const input = (page: Page) => page.getByTestId("chat-message-input").filter({ visible: true });

/** Notes every error page and reload prompt drawn, however briefly, and marks the document. */
async function watch(page: Page): Promise<void> {
  await page.addInitScript(([offline, stale]) => {
    const w = window as unknown as { __seen: string[]; __mark: number };
    w.__seen = [];
    const look = () => {
      const text = document.body?.innerText ?? "";
      for (const said of [offline, stale]) if (text.includes(said) && !w.__seen.includes(said)) w.__seen.push(said);
      if (document.querySelector('[data-testid="bundle-stale-toast"]') && !w.__seen.includes("toast")) w.__seen.push("toast");
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
  }, [OFFLINE, STALE] as const);
}
const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: string[] }).__seen);

/**
 * Every part that is retried is imported by hand here, as a retry does, and has
 * to hand back what its file exports: a chunk another one starts sharing gets
 * short names, and the part would come back from a network drop as `undefined`.
 */
test("BUNDLE-TOAST-03: each part that is retried comes back whole", async ({ page, request }) => {
  const src = join(__dirname, "../../client/src");
  const names = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || file.includes(".test.")) continue;
    for (const m of readFileSync(join(src, file), "utf8").matchAll(/retrying(?:Chunk|Named)\('(\w+)'/g)) names.add(m[1]!);
  }
  expect(names.size).toBeGreaterThan(40);
  const entry = /src="(\/assets\/index-[^"]+\.js)"/.exec(await (await request.get("/")).text())![1]!;
  const bundle = await (await request.get(entry)).text();
  const files = [...names].flatMap((name) => {
    const file = new RegExp(`\\./(${name}-[\\w-]{8}\\.js)`).exec(bundle)?.[1] ?? new RegExp(`assets/(${name}-[\\w-]{8}\\.js)`).exec(bundle)?.[1];
    return file ? [[name, file] as const] : [];
  });
  expect(files.length, `${entry}: ${bundle.length} characters, ${bundle.slice(0, 60)}`).toBeGreaterThan(40);
  await page.goto(`/topic/${topicId}`);
  await expect(input(page)).toBeVisible({ timeout: 30_000 });
  const missing = await page.evaluate(async ([list, unwrap, named]) => {
    const exportsOf = new Function(`return ${unwrap}`)() as (m: object, name: string) => object;
    const out: string[] = [];
    for (const [name, file] of list) {
      const got = exportsOf(await import(`/assets/${file}`) as object, name);
      const wanted = named[name] ?? name;
      if (!(wanted in got) && !("default" in got)) out.push(name);
    }
    return out;
  }, [files, exportsOf.toString(), { toolWordsChunk: "toolPhrase", topicBrowserWindow: "ensureTopicWindowLoaded", personWait: "whyNotPerson" } as Record<string, string>] as const);
  expect(missing).toEqual([]);
});

for (const view of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`at ${view.width}`, () => {
    test.use({ viewport: view, locale: "it-IT" });

    test("BUNDLE-TOAST-03b: the first three loads of the chat are cut, and it opens with no error page", async ({ page }) => {
      let cut = 0;
      await watch(page);
      await page.route(CHAT_CHUNK, (route) => {
        // The probe answers: after a change of network the server is there at once.
        if (route.request().method() === "HEAD" || cut >= 3) return route.continue();
        cut += 1;
        return route.abort("connectionreset");
      });
      await page.goto(`/topic/${topicId}`);
      await expect(input(page)).toBeVisible({ timeout: 30_000 });
      expect(cut).toBe(3);
      expect(await seen(page), "error pages or prompts drawn on the way").toEqual([]);
    });

    // The shared files too: a browser never asks again for one that failed, whoever imports it.
    test("BUNDLE-TOAST-03c: every part loaded at the opening is cut once, and the app opens whole", async ({ page, request }) => {
      const own = await (await request.get("/")).text();
      const cut = new Set<string>();
      await watch(page);
      await page.route(ANY_CHUNK, (route) => {
        const file = new URL(route.request().url()).pathname;
        if (own.includes(file) || cut.has(file) || route.request().method() === "HEAD") return route.continue();
        cut.add(file);
        return route.abort("connectionreset");
      });
      await page.goto(`/topic/${topicId}`);
      await expect(input(page)).toBeVisible({ timeout: 45_000 });
      expect(cut.size, "files cut").toBeGreaterThan(50);
      expect(await seen(page), "error pages or prompts drawn on the way").toEqual([]);
      await input(page).fill("una riga scritta dopo");
      await expect(input(page)).toHaveValue("una riga scritta dopo");
    });

    test("BUNDLE-TOAST-03d: the network is away for every part, and comes back: they all return with no press", async ({ page, request }) => {
      const own = await (await request.get("/")).text();
      const away = (route: Route) => (own.includes(new URL(route.request().url()).pathname) ? route.continue() : route.abort("internetdisconnected"));
      await page.route(ANY_CHUNK, away);
      await page.goto(`/topic/${topicId}`);
      await expect(page.getByRole("heading", { name: OFFLINE }).filter({ visible: true }).first()).toBeVisible({ timeout: 45_000 });
      await page.unroute(ANY_CHUNK, away);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(input(page)).toBeVisible({ timeout: 45_000 });
      await expect(page.getByRole("heading", { name: OFFLINE })).toHaveCount(0);
    });

    test("BUNDLE-TOAST-03e: with no network the page says so, and Retry brings the chat back with no reload", async ({ page }) => {
      await watch(page);
      const away = (route: Route) => route.abort("internetdisconnected");
      await page.route(CHAT_CHUNK, away);
      await page.goto(`/topic/${topicId}`);
      await expect(page.getByRole("heading", { name: OFFLINE })).toBeVisible({ timeout: 45_000 });
      expect(await seen(page), "nothing about an old build").toEqual([OFFLINE]);
      await page.evaluate(() => { (window as unknown as { __mark: number }).__mark = 1; });

      await page.unroute(CHAT_CHUNK, away);
      await page.getByRole("button", { name: "Riprova", exact: true }).click();
      await expect(input(page)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("heading", { name: OFFLINE })).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { __mark?: number }).__mark), "the same document").toBe(1);
    });

    test("BUNDLE-TOAST-03g: the server was away with the wifi on: when its link opens again the chat returns with no press", async ({ page }) => {
      const links: WebSocketRoute[] = [];
      await page.routeWebSocket(/\/ws(?:\?|$)/, (ws) => { ws.connectToServer(); links.push(ws); });
      const away = (route: Route) => route.abort("connectionrefused");
      await page.route(CHAT_CHUNK, away);
      await page.goto(`/topic/${topicId}`);
      const offline = page.getByRole("heading", { name: OFFLINE });
      await expect(offline).toBeVisible({ timeout: 45_000 });
      await page.unroute(CHAT_CHUNK, away);
      // The chunk is there again, and nothing has said so yet.
      await page.waitForTimeout(1_500);
      await expect(offline).toBeVisible();
      await links.at(-1)!.close({ code: 4000, reason: "the server restarts" });
      await expect(input(page)).toBeVisible({ timeout: 45_000 });
      await expect(offline).toHaveCount(0);
    });

    test("BUNDLE-TOAST-03f: a chunk the server no longer has is an old build, said at once", async ({ page }) => {
      const asked: string[] = [];
      await page.route(CHAT_CHUNK, (route) => {
        asked.push(route.request().method());
        return route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
      });
      await page.goto(`/topic/${topicId}`);
      await expect(page.getByRole("heading", { name: STALE })).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole("button", { name: "Ricarica", exact: true }).first()).toBeVisible();
      expect(asked.filter((m) => m === "HEAD"), `asked: ${asked.join(" ")}`).toHaveLength(1);
      await expect(page.getByRole("heading", { name: OFFLINE })).toHaveCount(0);
    });
  });
}
