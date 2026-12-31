/**
 * THE USAGE PAGE ON THE SERVER'S OWN COUNT (USAGE-40). `usage-page.spec.ts`
 * looks at the page on a made-up answer; here nothing answers for the server:
 * calls, people and quota readings are written where it reads them, and the
 * page must say what `GET /api/usage/quota` counted from them.
 *
 * It asks the same of either server: only `scripts/start-test-server.sh` knows
 * which one it started.
 *
 * @covers USAGE-40
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { restartTestServer } from "./helpers/restart-test-server";
import { openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { E2E_BASE, E2E_DATA_DIR, E2E_HOME, canonicalTmpRoot } from "./helpers/test-server";
import { QUOTA_USE_VIEWS, type QuotaUse } from "../../shared/quota-use";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 180_000 });

const HOUR = 3_600_000;
const HISTORY_DIR = join(E2E_HOME, ".topics", "usage-history");
const HISTORY = join(HISTORY_DIR, "history.jsonl");
const PEOPLE = ["Persona A", "Persona B"];
const PERIODS = [[7, "Ultimi 7 giorni"], [1, "Oggi"], [30, "Ultimi 30 giorni"]] as const;

/** The sqlite3 CLI, as the other specs do: CI's Node has no `node:sqlite`. */
const sql = (input: string) => execFileSync("sqlite3", [join(E2E_DATA_DIR, "topics.db")], { input: `.timeout 5000\n${input}` }).toString().trim();

/** Five weeks: a call and a reading every hour, the last week half again as fast as the others. */
function seedUsage(scene: Scene, now: number): void {
  const chats = Object.values(scene.chats).flat();
  const keys = chats.map((id) => sql(`SELECT session_key FROM topics WHERE id = '${id}';`));
  const lines = [
    "BEGIN;",
    `UPDATE topics SET provider = 'topics' WHERE id IN (${chats.map((id) => `'${id}'`).join(",")});`,
    ...PEOPLE.map((name, i) => `INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('live-p${i}', '${name}', ${now}, ${now});`),
  ];
  const level = { "lavoro@example.com": 0, "riserva@example.com": 0 };
  const readings: string[] = [];
  const hours = 35 * 24;
  for (let i = 0; i <= hours; i++) {
    const at = now - (hours - i) * HOUR - 5 * 60_000;
    const fast = hours - i < 7 * 24 ? 1.5 : 1;
    for (const [account, step] of [["lavoro@example.com", 0.3], ["riserva@example.com", 0.1]] as const) {
      // A new week starts every seven days, as an account's does.
      level[account] = i % 168 === 0 ? 0 : level[account] + step * fast;
    }
    readings.push(JSON.stringify({ t: Math.round(at / 1000), s: Object.fromEntries(Object.entries(level).map(([a, v]) => [`claude|${a}|7d`, Math.round(v * 100) / 100])) }));
    const sk = keys[i % keys.length];
    const model = i % 3 === 0 ? "claude-sonnet-5-5" : "claude-opus-5-5";
    lines.push(
      `INSERT INTO messages (id, session_key, role, content, timestamp, author_person_id) VALUES ('live-u${i}', '${sk}', 'user', 'Richiesta ${i % 9}', '${new Date(at - 12 * 60_000).toISOString()}', 'live-p${i % 5 === 0 ? 1 : 0}');`,
      `INSERT INTO messages (id, session_key, role, timestamp, model, usage_prompt_tokens, usage_completion_tokens) VALUES ('live-a${i}', '${sk}', 'assistant', '${new Date(at - 10 * 60_000).toISOString()}', '${model}', ${20_000 + (i % 5) * 9_000}, 900);`,
    );
  }
  sql([...lines, "COMMIT;"].join("\n"));
  mkdirSync(HISTORY_DIR, { recursive: true });
  writeFileSync(HISTORY, `${readings.join("\n")}\n`);
}

async function openPage(page: Page): Promise<void> {
  await page.goto("/");
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
    return document.querySelector('[data-testid="hub-usage-section"]') !== null;
  }), { timeout: 40_000 }).toBe(true);
}

test.describe("the usage page on the server's own count", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;
  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-usage-live-${Date.now().toString(36)}`);
    seedUsage(scene, Date.now());
    // The server keeps its last count for five minutes, and a spec before this one may have asked for it.
    await restartTestServer();
    hub = await startFakeHub();
    await resetPaneStore(request, []);
    await openSceneInSidebar(request, scene);
  });
  test.afterAll(async ({ request }) => {
    await hub?.close();
    unlinkSync(HISTORY);
    sql("DELETE FROM messages WHERE id LIKE 'live-%'; DELETE FROM people WHERE id LIKE 'live-p%';");
    await scene?.cleanup(request);
    await restartTestServer();
  });

  test("what the page says is what the server counted: three periods, four views", async ({ browser, request }, info) => {
    const read = async (days: number) => (await (await request.get(`${E2E_BASE}/api/usage/quota?days=${days}`)).json()) as QuotaUse;
    await expect.poll(async () => (await read(7)).read, { timeout: 60_000 }).toBe(true);
    const ctx = await browser.newContext({ baseURL: E2E_BASE, viewport: { width: 1440, height: 900 }, locale: "it-IT", timezoneId: "Europe/Rome" });
    const page = await ctx.newPage();
    const asked: string[] = [];
    page.on("response", (r) => { if (r.url().includes("/api/usage/quota?")) asked.push(`${r.status()} ${new URL(r.url()).search}`); });
    try {
      await openPage(page);
      const who = page.getByTestId("usage-who");
      await expect(who.getByTestId("usage-who-total")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("usage-speed-title")).toContainText("Più veloce del solito");
      await expect(page.getByTestId("usage-day")).toHaveCount(7);
      for (const [days, label] of PERIODS) {
        if (days !== 7) {
          await page.getByTestId("usage-period").click();
          await page.getByRole("option", { name: label, exact: true }).click();
        }
        await expect(page.getByTestId("usage-period")).toHaveText(label);
        const answer = await read(days);
        expect(answer.read).toBe(true);
        for (const view of QUOTA_USE_VIEWS) {
          const rows = answer.views[view];
          expect(rows.reduce((s, r) => s + r.points, 0), `${days} ${view}`).toBeCloseTo(answer.total, 2);
          await who.getByTestId(`usage-view-${view}`).click();
          await expect(who).toHaveAttribute("data-view", view);
          const more = who.getByTestId("usage-who-more");
          if (await more.count()) await more.click();
          await expect(who.getByTestId("usage-row")).toHaveCount(rows.length);
          const shown = await who.getByTestId("usage-row").evaluateAll((all) => all.reduce((s, r) => s + (Number.parseInt(r.lastElementChild!.textContent!, 10) || 0), 0));
          expect(shown, `${days} ${view}`).toBe(Math.round(answer.total));
          if (view === "project" && days !== 1) for (const name of Object.keys(scene!.chats)) await expect(who.getByTestId("usage-who-rows")).toContainText(name);
          if (view === "person" && days !== 1) for (const name of PEOPLE) await expect(who.getByTestId("usage-who-rows")).toContainText(name);
        }
        await who.getByTestId("usage-view-project").click();
        // Until 01:05 of the server's day «today» has one reading of the hourly seed and no rise, so no row to open (31/12: three queue runs).
        if (answer.views.project.length === 0) continue;
        await who.getByTestId("usage-row").first().click();
        await expect(who.getByTestId("usage-facts")).toBeVisible();
        await page.mouse.move(0, 0);
        await page.screenshot({ path: info.outputPath(`vera-${days}-giorni.png`) });
        await who.getByTestId("usage-row").first().click();
      }
      expect(asked.filter((a) => !a.startsWith("200"))).toEqual([]);
      for (const [days] of PERIODS) expect(asked.join()).toContain(`days=${days}`);
    } finally { await ctx.close(); }
  });
});
