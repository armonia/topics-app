/**
 * A PART OF THE APP THAT DOES NOT ARRIVE BECAUSE OF THE NETWORK IS ASKED FOR
 * AGAIN: the wifi passes to mobile data while the chat's chunk is on its way,
 * and the chat opens as if nothing had happened. Only a network that stays away
 * puts a page up, and it says so; a chunk the server no longer has is an old
 * build, said at once.
 *
 * @covers BUNDLE-TOAST-02, BUNDLE-TOAST-03
 */
import { expect, test, type APIRequestContext, type Page, type Route, type WebSocketRoute } from "@playwright/test";
import ts from "typescript";
import { relinked } from "../../client/src/lib/freshModule";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { dialog, row } from "./helpers/chat-delete";
import { E2E_BASE } from "./helpers/test-server";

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

/** Every script of the built app, from the page's own down to what the last part loads. */
async function bundle(request: APIRequestContext): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const named = (text: string) => [...text.matchAll(/["'`/]([\w.-]+-[\w-]{8}\.js)\b/g)].map((m) => m[1]!).filter((file) => !files.has(file));
  let next = named(await (await request.get("/")).text());
  while (next.length) {
    for (const file of next) files.set(file, "");
    const texts = await Promise.all(next.map(async (file) => {
      const res = await request.get(`/assets/${file}`);
      const text = res.ok() && !res.headers()["content-type"]?.includes("text/html") ? await res.text() : "";
      files.set(file, text);
      return text;
    }));
    next = [...new Set(texts.flatMap(named))];
  }
  return files;
}

/** Every `import("./X.js")` in a script: the function it is written in, and whether that function is handed to the door. */
function importsIn(code: string): { words: string; handed: boolean }[] {
  const found: { words: string; handed: boolean }[] = [];
  const look = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0]!)) {
      let fn: ts.Node = node;
      while (fn.parent && !ts.isArrowFunction(fn)) fn = fn.parent;
      const call = fn.parent as ts.Node | undefined;
      found.push({ words: fn.getText(), handed: !!call && ts.isCallExpression(call) && call.arguments[0] === fn && call.arguments.length > 1 });
    }
    node.forEachChild(look);
  };
  if (/\bimport\(/.test(code)) look(ts.createSourceFile("part.js", code, ts.ScriptTarget.Latest, true));
  return found;
}

/**
 * A retry runs the words of an import again, away from the script they were
 * written in. All of them are run that way here: words that leaned on a name
 * around them would throw, and a part would come back from a network drop empty.
 */
test("BUNDLE-TOAST-03: every import of the app can be run again, and comes back whole", async ({ page, request }) => {
  const all = [...(await bundle(request)).values()].flatMap(importsIn);
  expect(all.length, "imports in the bundle").toBeGreaterThan(150);
  expect(all.filter((i) => !i.handed).map((i) => i.words.slice(0, 120)), "imports outside the one function the door hangs on").toEqual([]);
  await page.goto(`/topic/${topicId}`);
  await expect(input(page)).toBeVisible({ timeout: 30_000 });
  const broken = await page.evaluate(async (words) => {
    const out: string[] = [];
    for (const said of words) {
      try {
        const copy = URL.createObjectURL(new Blob([`export default ${said}`], { type: "text/javascript" }));
        let part = await ((await import(copy)) as { default: () => Promise<unknown> }).default();
        // Vite keeps what a `.then` of the source does to the part as a function to call after.
        if (typeof part === "function") part = (part as () => unknown)();
        const names = part === null || typeof part !== "object" ? [] : Object.values(part);
        if (names.length === 0 || names.includes(undefined)) out.push(`${said.slice(0, 120)}: a name is missing`);
      } catch (error) {
        out.push(`${said.slice(0, 120)}: ${String(error).slice(0, 120)}`);
      }
    }
    return out;
  }, [...new Set(all.map((i) => relinked(i.words, (file) => `${E2E_BASE}/assets/${file}`)))]);
  expect(broken).toEqual([]);
});

test.describe("what a press opens", () => {
  test.use({ viewport: { width: 1440, height: 900 }, locale: "it-IT" });
  const askToDelete = async (page: Page) => {
    await row(page, "Ricette d'inverno").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Elimina per sempre" }).click();
  };

  // Neither was ever asked for again: with the first one cut, its window never opened.
  test("BUNDLE-TOAST-03h: every file is cut once, and each window opens with no error page", async ({ page, request }) => {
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
    const opened = [
      { file: "DeleteChatHost", press: () => askToDelete(page), window: dialog(page) },
      { file: "KeyboardShortcuts", press: () => page.keyboard.press("ControlOrMeta+/"), window: page.getByRole("dialog", { name: "Scorciatoie" }) },
    ];
    for (const { file, press, window } of opened) {
      await press();
      await expect(window, file).toBeVisible({ timeout: 20_000 });
      expect([...cut].filter((name) => name.includes(`/${file}-`)), `${file} was cut once`).toHaveLength(1);
      await page.keyboard.press("Escape");
      await expect(window).toHaveCount(0);
    }
    expect(await seen(page), "error pages or prompts drawn on the way").toEqual([]);
  });

  // React keeps the first failure of a lazy part: nothing but a reload brought it back.
  test("BUNDLE-TOAST-03j: the network is away past the last try: once it is back the window opens with no press", async ({ page }) => {
    const away = (route: Route) => route.abort("internetdisconnected");
    const part = /\/assets\/DeleteChatHost-[^/?]*\.js(\?.*)?$/;
    await watch(page);
    await page.route(part, away);
    await page.goto(`/topic/${topicId}`);
    await expect(input(page)).toBeVisible({ timeout: 30_000 });
    await askToDelete(page);
    await expect(page.getByRole("heading", { name: OFFLINE })).toBeVisible({ timeout: 45_000 });
    await page.unroute(part, away);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(dialog(page)).toBeVisible({ timeout: 20_000 });
    await expect(input(page)).toBeVisible();
    expect(await seen(page), "nothing about an old build").toEqual([OFFLINE]);
  });

  test("BUNDLE-TOAST-03i: a window the server no longer has is an old build, and the notice says so", async ({ page }) => {
    await watch(page);
    await page.route(/\/assets\/DeleteChatHost-[^/?]*\.js(\?.*)?$/, (route) => route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" }));
    await page.goto(`/topic/${topicId}`);
    await expect(input(page)).toBeVisible({ timeout: 30_000 });
    await askToDelete(page);
    await expect(page.getByText(STALE).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("button", { name: "Ricarica", exact: true }).first()).toBeVisible();
    expect(await seen(page), "the network is not blamed").not.toContain(OFFLINE);
  });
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
