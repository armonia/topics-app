/**
 * THE WORK OF A CHAT: A PANEL ON THE RIGHT, OR ONE ROW (CHAT-WORK-01/02).
 *
 * The chat's own width decides. Opened by hand, the panel never shrinks the
 * reading column and never covers it; on a narrower chat it stands over its right, and on the phone it is a sheet.
 * With `WORK_SHOT_DIR` set the page is photographed.
 *
 * @covers CHAT-WORK-01, CHAT-WORK-02
 */
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { openChatWork } from "./helpers/chat-work";

hermetic(test);
const NAME = "Schede prodotto sul telefono " + Date.now();
let topicId = "";

test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, NAME)).id;
  const sessionKey = `topic:${topicId.slice(0, 8)}`;
  const now = Date.now();
  let parentId: string | undefined;
  const lines: ["user" | "assistant", string][] = [
    // Enough of a conversation to scroll the question out of view.
    ...Array.from({ length: 8 }, (_, i): ["user" | "assistant", string][] => [["user", `Come va la scheda ${i + 1}?`], ["assistant", `La scheda ${i + 1} è a posto.\n\nHo ricontrollato la foto, il prezzo e le taglie.\n\nManca solo la prova sul telefono.`]]).flat(),
    ["user", "Le schede prodotto sul telefono sono lente e la foto grande arriva dopo il testo. Sistemiamole tutte prima di gennaio."],
    ["assistant", "Ho guardato le dodici schede più visitate. **La foto grande pesa 1,8 MB** e il telefono la scarica intera anche quando ne mostra un quarto.\n\nDivido il lavoro in quattro pezzi, così vanno avanti insieme."],
    ["user", "Quanto manca? Domani mattina vorrei vederle dal telefono."],
    ["assistant", "Due schede su tre sono pronte. Finisco stanotte e domani alle 9 trovi il link qui, con le foto prima e dopo di ognuna."],
  ];
  for (const [i, [role, content]] of lines.entries()) {
    parentId = (await seedMessage(request, { sessionKey, role, content, parentId, timestamp: new Date(now - 60_000 + i * 1_000).toISOString() })).id;
  }
  await request.put(`/api/topics/${topicId}/goal`, { data: { content: "Schede prodotto veloci e leggibili sul telefono" } });
  const goal = (await (await request.get(`/api/topics/${topicId}/goal`)).json()) as { goal: { id: string } };
  // The shape of a plan at work: forty-one steps of a sentence each, eleven done, one in progress.
  const step = (_: unknown, i: number) => ({
    content: `Scheda ${i + 1}: rifare le foto leggere, controllare prezzi e taglie, rileggere il testo in inglese e provarla sul telefono prima di mandare il link`,
    status: i < 11 ? "completed" : i === 11 ? "in_progress" : "pending",
  });
  for (const question of ["Il listino nuovo si chiama «Listino 2027» o «Prezzi di gennaio»?", "La foto grande resta anche sulle schede senza sconto?"]) {
    const asked = await request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, { data: { class: "decision", question, options: [{ label: "La prima" }, { label: "La seconda" }] } });
    expect(asked.ok(), await asked.text()).toBe(true);
  }
  await request.put(`/api/goals/${goal.goal.id}/steps`, { data: { steps: Array.from({ length: 41 }, step) } });
});
test.afterAll(async ({ request }) => { if (topicId) await deleteTopic(request, topicId); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, [topicId]); });

/** The address opens the chat by itself: only when it does not, the caller goes through the sidebar. */
const comes = (what: Locator) => what.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);

/** The windows the approved boards were drawn at, so the two are read at the same size. */
const WINDOWS = [[390, 844], [834, 1112], [1024, 768], [1440, 900], [3440, 1440]] as const;

for (const [width, height] of WINDOWS) {
  /** The chat has room for the panel beside its text. */
  const wide = width >= 1440;
  test(`the work of the chat at ${width}`, async ({ page }) => {
    // Its own waits are of twenty seconds each, and when asked it photographs eight full pages.
    test.setTimeout(process.env.WORK_SHOT_DIR ? 150_000 : 90_000);
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const agent = (id: string, name: string, preview: string, min: number, state = "working") => ({ kind: "agent", id, name, runtime: "cli", state, preview, startedAt: at(min) });
    await page.route(`**/api/topics/${topicId}/live-work`, (route) => route.fulfill({ json: { rows: [
      agent("w1", "Foto leggere per le schede", "Edit: client/src/product/Photo.tsx", 74),
      agent("w2", "Pagina dei prezzi", "Bash: bun test src/pricing/Pricing.test.tsx", 38),
      agent("w3", "Prove sul telefono", "Le prime otto schede passano", 27),
      agent("w4", "Testi delle schede in inglese e in tedesco, riletti da capo", "Read: client/src/product/copy.en.ts", 12),
      agent("w5", "Modulo d'ordine", "Bash: cd client && rg -n Order src | head", 9),
      agent("w6", "Link per la prova di domani", "", 4, "awaiting"),
    ] } }));
    await page.setViewportSize({ width, height });
    await page.goto(`/?topic=${topicId}`);
    const row = page.getByTestId("chat-work-row");
    if (!(await comes(row))) {
      await page.getByRole("treeitem", { name: new RegExp(NAME) }).first().click({ timeout: 20_000 }).catch(() => {});
    }
    await expect(row.getByTestId("chat-work-plan")).toHaveText("11 di 41", { timeout: 20_000 });
    // What it needs from the person comes first; whole on screen, there is no way to it. Who works is on the second row.
    await expect(row.getByTestId("chat-standing")).toHaveText("Aspetta 2 tue risposte", { timeout: 20_000 });
    await expect(row.getByTestId("chat-work-names")).toContainText("Foto leggere per le schede");
    await expect(row.getByTestId("chat-standing-answer")).toHaveCount(0);
    const shoot = async (name: string) => {
      const dir = process.env.WORK_SHOT_DIR;
      if (!dir) return;
      for (const scheme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.screenshot({ path: join(dir, `${name}-${width}-${scheme}-${test.info().project.name}.png`) });
      }
    };
    /** Read further up, the question is out of sight: now the panel leads back to it. */
    const shootAway = async () => {
      const deck = page.getByTestId("questions-deck");
      await page.mouse.move(500, 300);
      await page.mouse.wheel(0, -900);
      await expect(row.getByTestId("chat-standing")).toHaveText("Aspetta 2 tue risposte");
      await shoot("domanda-fuori-vista");
      await row.getByTestId("chat-standing-answer").click();
      await expect(deck).toBeInViewport({ ratio: 0.98 });
      await expect(row.getByTestId("chat-standing-answer")).toHaveCount(0);
    };
    // On the phone the card is measured at rest: the caret holds it on two rows (CHAT-FIELD-03).
    if (width === 390) {
      const field = page.getByTestId("chat-message-input");
      await field.blur();
      await expect.poll(async () => (await page.getByTestId("composer-row").boundingBox())!.height).toBeLessThan(64);
    }
    // In the list itself: while the chat loads, a narrower preview of its last message stands over it.
    const words = page.getByTestId("chat-scroll-container").getByTestId("virtuoso-item-list").getByText("Due schede su tre sono pronte").first();
    const closed = (await words.boundingBox())!;
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(48);
    await shoot("chiusa");
    // Closed, the text keeps most of the pane: from under the bar over the chat to the row.
    const pane = await page.getByTestId("chat-input-area").filter({ visible: true }).evaluate((el) => {
      const box = el.parentElement!.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom };
    });
    const share = ((await row.boundingBox())!.y - pane.top) / (pane.bottom - pane.top);
    test.info().annotations.push({ type: "text", description: `${width}: ${Math.round(share * 100)}%` });
    console.log(`TESTO ${test.info().project.name} ${width}x${height} ${(share * 100).toFixed(1)}% row ${Math.round((await row.boundingBox())!.y)} field ${Math.round((await page.getByTestId("composer-card").boundingBox())!.y)} pane ${Math.round(pane.top)}-${Math.round(pane.bottom)}`);
    expect(share, "the text has at least 60% of the pane").toBeGreaterThanOrEqual(0.6);
    await row.getByTestId("chat-work-toggle").click();
    const phone = width === 390;
    const surface = page.getByTestId(phone ? "chat-work-sheet" : "chat-work-panel");
    await expect(surface.getByTestId("subagent-row")).toHaveCount(phone ? 3 : 6);
    // Beside the text or over it, a panel blocks nothing: no veil on the page.
    if (!phone) await expect(page.locator(".modal-backdrop-enter")).toHaveCount(0);
    // Open, the counts are in the panel: the row keeps only how the chat stands.
    if (!phone) await expect(row.getByTestId("chat-work-plan")).toHaveCount(0);
    for (const name of await surface.getByTestId("live-work-name").all()) {
      expect(await name.evaluate((el) => el.getClientRects().length === 1 && el.clientHeight < 24), "a name is one line").toBe(true);
    }
    await expect(surface.getByTestId("chat-work-done")).toHaveText("11 fatti");
    await expect(surface.getByTestId("chat-work-rest")).toHaveText("altri 24 passi");
    await shoot("aperta");
    const open = (await words.boundingBox())!;
    expect(open.width, "the text keeps its width").toBeCloseTo(closed.width, 0);
    expect(open.y, "and its height on the page").toBeCloseTo(closed.y, 0);
    if (wide) expect(open.x + open.width, "the panel is beside the text").toBeLessThan((await surface.boundingBox())!.x);
    if (wide) await shootAway();
    const steps = surface.getByTestId("chat-work-plan").locator("p");
    await expect(steps).toHaveCount(6);
    await surface.getByTestId("chat-work-rest").click();
    await expect(steps).toHaveCount(30);
    // The panel scrolls by itself: the page and the chat stay where they are.
    await surface.getByTestId("chat-work-rest").hover();
    await page.mouse.wheel(0, 600);
    const before = (await words.boundingBox())!.y;
    await expect.poll(() => surface.locator(".work-flat").first().evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect((await words.boundingBox())!.y, "the chat does not scroll with it").toBeCloseTo(before, 0);
    if (!wide) expect((await words.boundingBox())!.y).toBeCloseTo(closed.y, 0);
  });
}

for (const width of [1440, 390]) {
  test(`a quiet chat at ${width}: no row, a breath in its place, and work that starts moves no text`, async ({ page, request }) => {
    const quiet = (await createTopic(request, "Chat quieta " + Date.now())).id;
    try {
      const sessionKey = `topic:${quiet.slice(0, 8)}`;
      let parentId: string | undefined;
      for (let i = 0; i < 12; i++) {
        const role = i % 2 ? "assistant" : "user";
        parentId = (await seedMessage(request, { sessionKey, role, parentId, content: i % 2 ? `Alle ${i + 3} a Tokyo sono le ${i + 11}.\n\nIl fuso è di otto ore, e in Giappone l'ora legale non c'è.` : `E alle ${i + 4}?` })).id;
      }
      await resetPaneStore(request, [quiet]);
      let rows: unknown[] = [];
      await page.route(`**/api/topics/${quiet}/live-work`, (route) => route.fulfill({ json: { rows } }));
      await page.setViewportSize({ width, height: 860 });
      const dir = process.env.WORK_SHOT_DIR;
      // In the list itself: while the chat loads, a preview of its last message stands over it.
      const last = page.getByTestId("chat-scroll-container").getByTestId("virtuoso-item-list").getByText("Alle 14 a Tokyo", { exact: false });
      const card = page.getByTestId("composer-card");
      const place = page.getByTestId("chat-work-row");
      const seat = page.getByTestId("chat-work-place");
      /** The chat open and at rest at its bottom. */
      const measure = async (shot: string) => {
        await page.goto(`/?topic=${quiet}`);
        if (!(await comes(last))) await page.getByRole("treeitem", { name: /Chat quieta/ }).first().click({ timeout: 10_000 }).catch(() => {});
        await expect(last).toBeVisible({ timeout: 20_000 });
        await expect.poll(() => page.locator('[data-testid="chat-message-list"]:visible').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
        if (rows.length) await expect(place).toContainText("Aspetta 2 agenti", { timeout: 20_000 });
        if (dir) await page.screenshot({ path: join(dir, `${shot}-${width}-${test.info().project.name}.png`) });
        return { words: (await last.boundingBox())!, card: (await card.boundingBox())!, place: (await (rows.length ? place : seat).boundingBox())! };
      };
      const without = await measure("senza-riga");
      await expect(place).toHaveCount(0);
      await expect(page.getByTestId("chat-work-toggle")).toHaveCount(0);
      expect(without.place.height, "a breath, not a hole").toBeLessThanOrEqual(12);
      const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
      rows = ["Orari di Tokyo", "Orari di Seul"].map((name, i) => ({ kind: "agent", id: `q${i}`, name, runtime: "cli", state: "working", preview: "Read: fusi.ts", startedAt }));
      const withRow = await measure("con-riga");
      expect(Math.abs(withRow.words.y - without.words.y), "the words stay where they were").toBeLessThanOrEqual(1);
      expect(Math.abs(withRow.card.y - without.card.y), "and so does the field").toBeLessThanOrEqual(1);
      expect(withRow.place.y, "over the air, not over the words").toBeGreaterThanOrEqual(withRow.words.y + withRow.words.height - 1);
    } finally { await deleteTopic(request, quiet); }
  });
}

test("a chat that widens keeps the panel as the person left it", async ({ page }) => {
  const at = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    // The panel follows the chat's own width, read a frame after the window's.
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
  };
  await at(1024);
  await page.goto(`/?topic=${topicId}`);
  const panel = page.getByTestId("chat-work-panel");
  await openChatWork(page);
  await expect(panel).toHaveAttribute("data-over", "true");

  // Wider: the same panel goes beside the text.
  await at(1600);
  await expect(panel).toBeVisible();
  await expect(panel).not.toHaveAttribute("data-over", "true");

  // Shut there, it does not come back in the narrow chat, nor in the wide one after it.
  await page.getByTestId("chat-work-close").click();
  await at(1024);
  await expect(page.getByTestId("chat-work-toggle").filter({ visible: true }).first()).toBeVisible();
  await expect(panel).toHaveCount(0);
  await at(1600);
  await expect(panel).toHaveCount(0);
});
