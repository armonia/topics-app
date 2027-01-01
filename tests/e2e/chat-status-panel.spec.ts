/**
 * WHAT A CHAT DOES OR WAITS FOR IS SAID IN ONE PLACE (CHAT-WORK-02).
 *
 * A turn over the real socket, then the waits it leaves: whatever happens, the
 * panel over the field is the only thing on screen that says it, at the foot of the
 * chat and scrolled away from it, and nothing moves when it comes, changes rows
 * or goes. The last test runs a real turn of three tall commands and a short
 * answer: the room they needed closes under the finished message (CHAT-SCROLL-02).
 *
 * @covers CHAT-WORK-02, CHAT-LIVEBAR-01, CHAT-SCROLL-02, CHAT-FIELD-02
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_HOME } from "./helpers/test-server";
import { nativeRuntime, nativeTopic } from "./helpers/turn-end-sampler";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);
test.setTimeout(90_000);

const WINDOWS = [[390, 844], [834, 1112], [1440, 900], [3440, 1440]] as const;
const startedAt = () => new Date(Date.now() - 12 * 60_000).toISOString();
const AGENTS = () => ["Foto leggere delle schede", "Testi del listino in inglese"].map((name, i) => ({ kind: "agent", id: `a${i}`, name, runtime: "cli", state: "working", preview: "Read: listino.ts", startedAt: startedAt() }));

/** Everything on screen that has ever said how a turn stands, but the panel. */
const ELSEWHERE = '[data-testid="live-turn-dock"], [data-testid="message-meta-row"][data-live="true"] *, [data-testid="reasoning-row"] canvas, [data-testid="chat-message-list"] [data-turn-loader="true"]';

async function seeded(request: APIRequestContext, name: string) {
  const { id } = await createTopic(request, name, { provider: "topics" });
  const sessionKey = `topic:${id.slice(0, 8)}`;
  let parentId: string | undefined;
  for (let i = 0; i < 14; i++) {
    const content = i % 2 ? `La scheda ${i} è a posto.\n\nHo ricontrollato la foto, il prezzo e le taglie.` : `Come va la scheda ${i + 1}?`;
    parentId = (await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content, parentId, timestamp: new Date(Date.now() - 90_000 + i * 1_000).toISOString() })).id;
  }
  await resetPaneStore(request, [id]);
  return { id, sessionKey };
}

async function show(page: Page, id: string, name: string) {
  await page.goto(`/?topic=${id}`);
  const last = page.getByTestId("chat-message-list").getByText("La scheda 13 è a posto.").last();
  if (!(await last.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false))) await page.getByRole("treeitem", { name: new RegExp(name) }).first().click();
  await expect(last).toBeVisible({ timeout: 20_000 });
  return last;
}

for (const [length, parent] of [["long", "Sviluppo del gioco: eroe e tigre che attraversano il villaggio"], ["short", "Gioco"]] as const) for (const colorScheme of ["dark", "light"] as const) {
  test(`who follows the chat is said at every width, ${length} name, ${colorScheme}`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme });
    const name = "Giocatore che cavalca";
    const chat = await seeded(request, name);
    await request.put(`/api/topics/${chat.id}/goal`, { data: { content: "Il giocatore cavalca la tigre" } });
    const { goal } = (await (await request.get(`/api/topics/${chat.id}/goal`)).json()) as { goal: { id: string } };
    const steps = Array.from({ length: 6 }, (_, i) => ({ content: `Passo ${i + 1}`, status: i < 3 ? "completed" : "pending" }));
    await request.put(`/api/goals/${goal.id}/steps`, { data: { steps } });
    await page.route(`**/api/topics/${chat.id}/live-work`, (r) => r.fulfill({ json: { rows: [] } }));
    const ws = await interceptWebSocket(page);
    try {
      await show(page, chat.id, name);
      const panel = page.getByTestId("chat-work-row").filter({ visible: true });
      await expect(async () => {
        ws.send({ type: "close-state:updated", topicId: chat.id, state: { phase: "waiting", handoff: null, waits: [{ key: "parent:p", kind: "parent", label: parent }] } } as never);
        await expect(panel.getByTestId("chat-standing")).toHaveAttribute("title", /la segue/, { timeout: 1_000 });
        await expect(panel.getByTestId("chat-work-plan")).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      const standing = panel.getByTestId("chat-standing");
      const long = `Non aspetta te: la segue ${parent}`;
      for (const width of [720, 420, 320, 300, 270]) {
        // The panel alone, as narrow as a tab beside three others.
        await panel.evaluate((el, w) => { const place = el.closest<HTMLElement>("[data-testid=chat-work-place]")!.parentElement!; place.style.maxWidth = `${w}px`; }, width);
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        await expect(standing, "whole under the pointer").toHaveAttribute("title", long);
        const seen = await standing.evaluate((el) => {
          const row = el.closest("[data-testid=chat-work-row]")!.getBoundingClientRect();
          const words = el.firstElementChild!;
          const clip = words.getBoundingClientRect();
          const shown = [...words.childNodes].find((n) => !(n instanceof Element) || (getComputedStyle(n).display !== "none" && n.getBoundingClientRect().width > 1))!.textContent!;
          // Measured with its font: WebKit ends the boxes of cut letters at the dots, and they would all count.
          const pen = document.createElement("canvas").getContext("2d")!;
          const { fontWeight, fontSize, fontFamily } = getComputedStyle(words);
          pen.font = `${fontWeight} ${fontSize} ${fontFamily}`;
          let n = words.scrollWidth - words.clientWidth <= 1 ? shown.length : 0;
          if (!n) while (n < shown.length && pen.measureText(`${shown.slice(0, n + 1)}…`).width <= words.clientWidth) n++;
          const text = shown.slice(0, n);
          const figures = el.closest("[data-testid=chat-work-row]")!.querySelector("[data-testid=chat-work-plan]")?.getBoundingClientRect();
          return { text, spare: words.scrollWidth - words.clientWidth, counts: !!figures && figures.top < row.bottom - 8 && figures.top < clip.bottom, heard: words.textContent };
        });
        const of = `${width}: ${JSON.stringify(seen)}`;
        expect(seen.text, of).toContain("la segue".slice(1));
        expect(seen.text.replace(/^.*a segue /, "").length, of).toBeGreaterThanOrEqual(Math.min(parent.length, 12));
        expect(seen.heard, "who listens hears it whole").toContain(long);
        if (width <= 420) expect(seen.text, of).toMatch(/^La segue /);
        // The counts go before a letter of it does.
        if (seen.spare > 1 && width <= 420) expect(seen.counts, of).toBe(false);
        if (length === "short") expect(seen.counts, `room for both, ${of}`).toBe(true);
        if (process.env.TITLE_SHOTS) await panel.screenshot({ path: join(process.env.TITLE_SHOTS, `riga-${length}-${colorScheme}-${width}.png`) });
      }
    } finally {
      await deleteTopic(request, chat.id);
    }
  });
}

for (const [width, height] of WINDOWS) for (const colorScheme of ["dark", "light"] as const) {
  test(`one state, in one place, that moves nothing: ${width} ${colorScheme}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme });
    const name = "Schede prodotto veloci";
    const chat = await seeded(request, name);
    const live: { rows: unknown[] } = { rows: [] };
    let waits: unknown[] = [];
    await page.route(`**/api/topics/${chat.id}/live-work`, (r) => r.fulfill({ json: live }));
    await page.route("**/api/local-waits*", (r) => r.fulfill({ json: { waits } }));
    // The bench's server never opened this turn: without its word the window would take it for over.
    let turn: string | null = null;
    await page.route("**/api/topics/streaming", (r) => r.fulfill({ json: { sessions: turn ? [{ topicId: chat.id, sessionKey: chat.sessionKey, state: turn }] : [] } }));
    const ws = await interceptWebSocket(page);
    const send = (frame: Record<string, unknown>) => ws.send({ sessionKey: chat.sessionKey, topicId: chat.id, messageId: "m-status", ...frame } as never);
    try {
      const last = await show(page, chat.id, name);
      const panel = page.getByTestId("chat-work-row").filter({ visible: true });
      const field = page.getByTestId("composer-card").filter({ visible: true });
      const list = page.getByTestId("chat-message-list").filter({ visible: true });
      // A notice of the system («no server yet») shortens the pane while it stands: measured without.
      await expect(page.getByTestId("system-notice").filter({ visible: true })).toHaveCount(0, { timeout: 20_000 });
      const foot = list.getByTestId("message-meta-row").last();
      const restingField = (await field.boundingBox())!;
      const restingText = (await last.boundingBox())!;
      await expect(panel, "at rest there is no panel").toHaveCount(0);
      const oneState = async (what: string) => {
        await expect(panel, what).toHaveCount(1);
        await expect(page.locator(ELSEWHERE).filter({ visible: true }), `${what}: said nowhere else`).toHaveCount(0);
        expect((await field.boundingBox())!.y, `${what}: the field stays where it was`).toBeCloseTo(restingField.y, 0);
        expect((await panel.boundingBox())!.height, `${what}: two rows at most`).toBeLessThanOrEqual(48);
      };

      // No ground of its own, and still no text behind it: the transcript ends right above, not higher.
      const endsAbove = async (what: string) => expect(await panel.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const over = el.closest<HTMLElement>("[data-testid=chat-work-place]")!.parentElement!;
        const kept = over.style.visibility;
        over.style.visibility = "hidden";
        const text = (y: number) => [0.1, 0.4, 0.7].filter((x) => document.elementFromPoint(box.left + box.width * x, y)?.closest("[data-testid=chat-message-list]")).length;
        const seen = { above: text(box.top - 3), behind: text(box.top + 2) + text(box.top + box.height / 2) + text(box.bottom - 2) };
        over.style.visibility = kept;
        return seen;
      }), what).toEqual({ above: 3, behind: 0 });
      // The end of the last message, its own row included, down to the line.
      const gap = async () => { const box = (await foot.boundingBox())!; return (await panel.boundingBox())!.y - box.y - box.height; };
      const wordsWhole = async (what: string) => {
        await expect.poll(gap, { message: `${what}: the last words are whole` }).toBeGreaterThanOrEqual(-1);
      };

      // Agents alone: the chat waits for them, over the air and not over the words.
      live.rows = AGENTS();
      await page.reload();
      await show(page, chat.id, name);
      await expect(panel).toContainText("Aspetta 2 agenti", { timeout: 20_000 });
      await expect(panel).toContainText("Foto leggere delle schede");
      await oneState("agents at work");
      expect((await last.boundingBox())!.y, "the words stay where they were").toBeCloseTo(restingText.y, 0);
      await wordsWhole("agents at work");
      await endsAbove("agents at work");

      // A turn: what it does, and who else works.
      turn = "streaming";
      send({ type: "stream:start" });
      send({ type: "stream:tool_call", toolCall: { id: "t1", name: "Bash", args: { command: "node look.mjs", description: "Scrive e lancia look.mjs" }, status: "running" } });
      await expect(panel.getByTestId("turn-running-tool")).toHaveText("Scrive e lancia look.mjs", { timeout: 15_000 });
      await expect(panel).not.toContainText("Aspetta 2 agenti");
      await expect(panel.getByTestId("chat-work-names")).toContainText("Foto leggere delle schede");
      await expect(panel.getByTestId("turn-timer")).toHaveText(/\d+ s/);
      await oneState("at work");
      await list.evaluate((el) => { el.scrollTop -= 400; });
      await oneState("at work, scrolled up");
      const bare = await panel.evaluate((el) => [el, el.firstElementChild!].every((n) => { const c = getComputedStyle(n); return c.backgroundColor === "rgba(0, 0, 0, 0)" && c.borderTopWidth === "0px"; }));
      expect(bare, "a line of the chat, not a box over it").toBe(true);
      if (await panel.getByTestId("chat-work-toggle").count()) {
        await panel.hover({ position: { x: 4, y: 4 } });
        expect(await panel.getByTestId("chat-work-toggle").evaluate((el) => { for (const a of el.getAnimations()) a.finish(); return getComputedStyle(el).backgroundColor; }), "nor under the pointer").toBe("rgba(0, 0, 0, 0)");
        await page.mouse.move(2, 2);
      }
      await endsAbove("scrolled up");
      const said = await page.getByTestId("chat-message-list").filter({ visible: true }).getByText(/^La scheda \d+ è a posto\.$/).first().boundingBox();
      const sign = await panel.getByTestId("chat-streaming-indicator").boundingBox();
      expect(Math.abs(sign!.x - said!.x), "it starts where the words of the chat start").toBeLessThanOrEqual(1);
      await expect(panel.getByTestId("turn-running-tool")).toBeVisible();
      // A message of many lines: the field takes them, and the line and the cut ride on it.
      const words = page.getByTestId("chat-message-input").filter({ visible: true });
      await words.fill(Array.from({ length: 9 }, (_, i) => `Riga ${i + 1} del messaggio`).join("\n"));
      await expect.poll(async () => (await field.boundingBox())!.height).toBeGreaterThan(restingField.height + 60);
      await endsAbove("a tall field, scrolled up");
      await words.fill("");
      await expect.poll(async () => (await field.boundingBox())!.y).toBeCloseTo(restingField.y, 0);
      await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await words.fill(Array.from({ length: 9 }, (_, i) => `Riga ${i + 1} del messaggio`).join("\n"));
      await expect.poll(async () => (await field.boundingBox())!.height).toBeGreaterThan(restingField.height + 60);
      await wordsWhole("a tall field, at the foot");
      await endsAbove("a tall field, at the foot");
      await words.fill("");
      await expect.poll(async () => (await field.boundingBox())!.y).toBeCloseTo(restingField.y, 0);

      // A question: the person's turn, with no clock beside it.
      turn = "waiting";
      send({ type: "stream:tool_result", toolCallId: "t1", id: "t1", result: "ok", status: "success" });
      send({ type: "stream:tool_call", toolCall: { id: "q1", name: "mcp__topics__ask_user_question", args: {}, status: "running" } });
      send({ type: "stream:tool_user_input_required", toolCallId: "q1", schema: { kind: "questions", questions: [{ question: "Come si chiama il listino?", header: "Listino", options: [{ label: "Listino 2027" }, { label: "Prezzi di gennaio" }], multiSelect: false }] } });
      await expect(panel).toContainText("Aspetta la tua risposta", { timeout: 15_000 });
      await expect(panel.getByTestId("turn-timer")).toHaveCount(0);
      await oneState("a question");
      send({ type: "stream:end" });
      // The server's list still names the turn that just ended: the line does not go back to it.
      await expect(panel).toContainText("Aspetta 2 agenti", { timeout: 3_000 });
      turn = null;

      // A file, until an hour.
      live.rows = [];
      const until = new Date(); until.setHours(23, 58, 0, 0);
      waits = [{ id: "w", sessionKey: chat.sessionKey, kind: "file", target: "/srv/prove/esito.txt", contains: null, onChange: false, since: startedAt(), expiresAt: until.toISOString(), lastSeen: null }];
      await page.reload();
      await show(page, chat.id, name);
      await expect(panel).toContainText("esito.txt", { timeout: 20_000 });
      await expect(panel.getByTestId("chat-standing-until")).toHaveText("fino alle 23:58");
      await oneState("a file");
      await wordsWhole("a file");
      await endsAbove("a file");

      // Nothing left: no panel, and nothing moved.
      waits = [];
      await page.reload();
      const rested = await show(page, chat.id, name);
      await expect(panel).toHaveCount(0);
      expect((await field.boundingBox())!.y).toBeCloseTo(restingField.y, 0);
      expect((await rested.boundingBox())!.y).toBeCloseTo(restingText.y, 0);
    } finally { await deleteTopic(request, chat.id); }
  });
}

test.describe("the room of a finished turn", () => {
  const tall = (n: number) => ({ name: "bash", input: { command: `for i in $(seq 1 14); do echo "scheda ${n}, foto $i"; done; sleep 2.2` } });
  let fake: FakeAnthropic | null = null;
  let undo: (() => void) | null = null;
  let workspace = "";
  test.beforeAll(async () => {
    fake = await startFakeAnthropic({ tall: [{ tools: [tall(1)] }, { tools: [tall(2)] }, { tools: [tall(3)] }, { text: "Le schede sono pronte." }] });
    undo = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "status-panel-"));
    expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    await nativeRuntime({ on: false }).catch(() => {});
    undo?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  for (const [width, height] of [[390, 844], [1440, 900]] as const) {
    test(`closes under the message, once and only downwards: ${width}`, async ({ page, request }) => {
      await page.setViewportSize({ width, height });
      const topic = await nativeTopic(request, "Schede a fine lavoro");
      try {
        await page.goto(`/?topic=${topic.id}`);
        const field = page.getByTestId("chat-message-input").filter({ visible: true });
        // `?topic=` opens it by itself: on a phone the column is folded and has no row to click.
        await expect(field).toBeVisible({ timeout: 30_000 });
        await field.fill("SCEN:tall vai");
        await field.press("Enter");
        await expect(page.getByTestId("chat-streaming-indicator")).toBeVisible({ timeout: 15_000 });
        // Every painted frame of the answer's text, from its first to well after the end.
        await page.evaluate(() => {
          const w = window as unknown as { __tops: number[] };
          w.__tops = [];
          const tick = () => {
            const walker = document.createTreeWalker(document.querySelector('[data-testid="chat-message-list"]')!, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent?.includes("Le schede sono pronte.")) {
              const range = document.createRange(); range.selectNodeContents(n); w.__tops.push(range.getBoundingClientRect().top);
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        await expect(page.getByTestId("chat-streaming-indicator")).toHaveCount(0, { timeout: 40_000 });
        await expect(page.getByTestId("message-duration").last()).toBeVisible({ timeout: 15_000 });
        // Nothing moves any more: the answer has rested for sixty painted frames.
        await expect.poll(() => page.evaluate(() => { const last = (window as unknown as { __tops: number[] }).__tops.slice(-60); return last.length === 60 && new Set(last).size === 1; }), { timeout: 10_000 }).toBe(true);
        const tops = await page.evaluate(() => (window as unknown as { __tops: number[] }).__tops);
        const back = tops.slice(1).filter((top, i) => top < tops[i]! - 1);
        expect(back, "the answer never goes back up").toEqual([]);
        const room = await page.evaluate(() => {
          const seen = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].filter((e) => e.offsetParent).at(-1)!.getBoundingClientRect();
          const meta = seen('[data-testid="message-meta-row"]');
          return { toRow: meta.top - seen(".message-content").bottom, toField: seen('[data-testid="composer-card"]').top - meta.bottom };
        });
        expect(room.toRow, "the message's row stands right under the answer").toBeLessThanOrEqual(8);
        // The panel's own air (48 and its margins) and no more than a line.
        expect(room.toField).toBeLessThanOrEqual(56 + 22);
      } finally { await deleteTopic(request, topic.id); }
    });
  }
});
