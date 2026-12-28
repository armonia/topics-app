/**
 * A MESSAGE BETWEEN SESSIONS, ON SCREEN: read without opening it, opened in
 * place, and clicked through to the exact message at its other end.
 *
 * The rows are seeded as the server writes them (`lib/message-route.ts`); how
 * the sender is proven has its own tests (`chat.message-sender.test.ts`).
 *
 * @covers CHAT-AGENTMSG-03, CHAT-AGENTMSG-04, CHAT-AGENTMSG-05
 */
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { archiveTopic, createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";

hermetic(test);

const PARAGRAPH = "The permissions sheet at 375 cuts the Allow button, so it goes above the keyboard, and the pairing code that has expired must say so instead of staying on screen as if it still worked.";
const LONG = `Two results.\n\n- **permissions**: ${PARAGRAPH}\n- **pairing**: ${PARAGRAPH}\n- \`web\`: the page still shows the old title\n\nThe reference shots are redone by the train.`;
const FOUR_LINES = "- first line\n- second line\n- third line\n- fourth line";

interface Chat { id: string; name: string; key: string }

async function chat(request: APIRequestContext, name: string): Promise<Chat> {
  const topic = await createTopic(request, name);
  const res = await request.get(`${E2E_BASE}/api/topics/${topic.id}`);
  const { topic: full } = (await res.json()) as { topic: { sessionKey: string } };
  return { id: topic.id, name, key: full.sessionKey };
}
const party = (c: Chat) => ({ kind: "chat", id: c.id, name: c.name, topicId: c.id });
const received = (request: APIRequestContext, from: Chat, to: Chat, content: string, over: { sourceMessageId?: string; replyTo?: string } = {}) =>
  seedMessage(request, { sessionKey: to.key, role: "user", content, blocks: [{ kind: "agent-message", route: { from: party(from), to: party(to), ...over } }] });
/** Enough answers to push what came before out of sight. */
async function filler(request: APIRequestContext, to: Chat, n: number) {
  for (let i = 0; i < n; i++) await seedMessage(request, { sessionKey: to.key, role: "assistant", content: `Step ${i}: ${PARAGRAPH}\n\n${PARAGRAPH}` });
}
async function open(page: Page, c: Chat) {
  await page.goto(`${E2E_BASE}/topic/${c.id}`);
  await expect(page.getByTestId("chat-scroll-container").first()).toBeVisible({ timeout: 30_000 });
  // On a phone the column covers the chat until one is opened by hand.
  await show(page, c);
}
const show = (page: Page, c: Chat) => page.evaluate((topicId) => window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId, mode: "permanent", reveal: true } })), c.id);
const row = (page: Page, text: string): Locator => page.getByTestId("session-message").filter({ hasText: text });
/** How many lines of text the short view shows, from its box. */
const linesOf = (l: Locator) => l.getByTestId("session-message-text").evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));

test.describe("messages between sessions", () => {
  test.describe.configure({ timeout: 120_000 });
  const made: string[] = [];
  const chatOf = async (request: APIRequestContext, name: string) => {
    const c = await chat(request, `${name} ${Date.now() % 100_000}`);
    made.push(c.id);
    return c;
  };
  test.afterEach(async ({ request }) => {
    for (const id of made.splice(0)) await deleteTopic(request, id).catch(() => {});
  });

  for (const width of [375, 1440]) {
    test(`at ${width} three lines are read without opening, and it opens in place`, async ({ page, request }) => {
      const design = await chatOf(request, "Design");
      const closing = await chatOf(request, "Closing");
      await seedMessage(request, { sessionKey: closing.key, role: "user", content: "How is the sheet going?" });
      await filler(request, closing, 2);
      await received(request, design, closing, LONG);
      await seedMessage(request, { sessionKey: closing.key, role: "assistant", content: "Got it, in that order." });
      await received(request, design, closing, FOUR_LINES);
      await seedMessage(request, { sessionKey: closing.key, role: "assistant", content: "Noted." });
      await resetPaneStore(request, [design.id, closing.id]);
      await page.setViewportSize({ width, height: 900 });
      await open(page, closing);

      const long = row(page, "Two results.");
      await expect(long).toBeVisible();
      await expect(long).toContainText(design.name);
      expect(await linesOf(long)).toBeCloseTo(3, 1);
      const size = (l: Locator) => l.evaluate((el) => getComputedStyle(el).fontSize);
      expect(await size(long.getByTestId("session-message-text")), "the size of the chat's own text")
        .toBe(await size(page.locator('[data-testid="chat-message"][data-role="assistant"] .message-content').last()));

      // Four lines are shown whole: nothing to open for one line more.
      const four = row(page, "fourth line");
      await expect(four.getByTestId("session-message-toggle")).toBeHidden();
      expect(await linesOf(four)).toBeCloseTo(4, 1);

      // Never the person's: no bubble, no number; the person's own prompt is still the first.
      await expect(page.getByTestId("prompt-number")).toHaveCount(await page.locator('[data-testid="chat-message"][data-role="user"]').count());
      await expect(page.locator('[data-testid="chat-message"]').filter({ hasText: "Two results." })).toHaveCount(0);

      const top = () => long.evaluate((el) => el.getBoundingClientRect().top);
      const before = await top();
      await long.getByTestId("session-message-toggle").click();
      await expect(long).toContainText("The reference shots are redone by the train.");
      await expect(long.getByTestId("session-message-toggle")).toHaveAttribute("aria-expanded", "true");
      expect(await linesOf(long)).toBeGreaterThan(4);
      await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThanOrEqual(1);

      // Left and found again, it is as it was.
      await show(page, design);
      await expect(long).toBeHidden();
      await show(page, closing);
      await expect(long.getByTestId("session-message-toggle")).toHaveAttribute("aria-expanded", "true");
    });
  }

  test("the name opens the exact message, in both ways", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    await filler(request, design, 3);
    const sent = await seedMessage(request, {
      sessionKey: design.key, role: "assistant", content: "I am telling Closing now.",
      blocks: [
        { kind: "tool", toolCall: { id: "send-1", name: "mcp__topics__send_chat_message", args: { topic_id: closing.id, message: LONG }, status: "success", startedAt: Date.now() } },
        { kind: "text", text: "I am telling Closing now." },
      ],
    });
    await filler(request, design, 8);
    await filler(request, closing, 3);
    const landed = await received(request, design, closing, LONG, { sourceMessageId: sent.id });
    await filler(request, closing, 8);
    await resetPaneStore(request, [design.id, closing.id]);

    // From where it was sent to the row it became…
    await open(page, design);
    const to = page.locator('[data-entry="call:send-1"]');
    // The reader scrolls up to it, as a hand on the wheel does.
    await page.mouse.move(700, 400);
    await expect.poll(async () => { await page.mouse.wheel(0, -300); const box = await to.boundingBox(); return !!box && box.y > 120 && box.y < 600; }, { timeout: 30_000, intervals: [150] }).toBe(true);
    await expect(to.getByTestId("session-message-open")).toHaveText(closing.name);
    await to.getByTestId("session-message-open").click();
    const at = page.locator(`[data-testid="session-messages"][data-message-id="${landed.id}"]`);
    await expect(at).toBeInViewport({ timeout: 20_000 });
    await expect(page.locator('[data-jump-highlight="true"]')).toContainText("Two results.");

    // …and back, to the turn it left from.
    await at.getByTestId("session-message-open").click();
    await expect(page.locator('[data-jump-highlight="true"]').filter({ hasText: "I am telling Closing now." })).toBeInViewport({ timeout: 20_000 });
  });

  // The landing corrects itself for two seconds: a row moved between press and release loses its click.
  test("the list landed on stays still under a press", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    await filler(request, closing, 5);
    const source = await received(request, design, closing, LONG);
    await filler(request, closing, 8);
    await received(request, closing, design, "Go on.", { sourceMessageId: source.id });
    await resetPaneStore(request, [design.id, closing.id]);
    await open(page, design);

    // In the page, armed before the click: the window of a press is 400ms, too short for a round trip.
    const moved = page.evaluate(async (id) => {
      const frame = () => new Promise((done) => requestAnimationFrame(done));
      const top = () => document.querySelector(`[data-jump-highlight="true"] [data-message-id="${id}"]`)?.getBoundingClientRect().top ?? 0;
      // At rest first: a hand presses a row it sees standing still.
      for (let still = 0, before = 0; still < 6; before = top()) { await frame(); still = top() > 0 && Math.abs(top() - before) < 1 ? still + 1 : 0; }
      const target = document.querySelector(`[data-message-id="${id}"]`)!;
      let list = target.parentElement!;
      while (list.scrollHeight <= list.clientHeight || !/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement!;
      const press = (type: string) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true }));
      const pressed = performance.now();
      press("pointerdown");
      // Off its place, as a landing not corrected yet leaves it.
      list.scrollTop += 60;
      const from = top();
      let last = from;
      while (performance.now() - pressed < 300) { last = top(); await frame(); }
      press("pointerup");
      return last - from;
    }, source.id);
    await row(page, "Go on.").getByTestId("session-message-open").click();
    expect(Math.abs(await moved)).toBeLessThanOrEqual(1);
  });

  test("after a reload the other chat's answer is still read, and opens whole", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    const message = "Go on.";
    // Longer than the page ships: only its beginning travels, the end is read on opening.
    const answer = `${LONG}\n\n${PARAGRAPH}\n\n${"One more line of the answer.\n\n".repeat(60)}The very last line.`;
    await seedMessage(request, { sessionKey: closing.key, role: "user", content: "Tell Design." });
    for (const [id, result] of [["send-long", answer], ["send-short", "Seen, thanks."]] as const) {
      await seedMessage(request, {
        sessionKey: closing.key, role: "assistant", content: `Told Design (${id}).`,
        blocks: [
          { kind: "tool", toolCall: { id, name: "mcp__topics__send_chat_message", args: { topic_id: design.id, message }, status: "success", startedAt: Date.now(), detail: { type: "agent_message", via: "send_chat_message", to: design.id, message, result } } },
          { kind: "text", text: `Told Design (${id}).` },
        ],
      });
    }
    await resetPaneStore(request, [design.id, closing.id]);
    await open(page, closing);
    await page.reload();
    const entry = (key: string) => page.locator(`[data-entry="${key}"]`);
    const long = entry("call:send-long:answer");
    await expect(long).toContainText("Two results.", { timeout: 30_000 });
    // Inside an assistant turn words may break anywhere: the one for the direction stays on one line (20px).
    expect((await long.locator("span").first().boundingBox())!.height).toBeLessThan(30);
    expect(await linesOf(long)).toBeCloseTo(3, 1);
    // Nothing to open on the short texts beside it.
    await expect(entry("call:send-short:answer")).toContainText("Seen, thanks.");
    for (const key of ["call:send-long", "call:send-short", "call:send-short:answer"]) {
      await expect(entry(key).getByTestId("session-message-toggle"), key).toBeHidden();
    }
    await expect(long).not.toContainText("The very last line.");
    await long.getByTestId("session-message-toggle").click();
    await expect(long).toContainText("The very last line.");
  });

  test("a run names the session once; the older ones open, and a word breaks it", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    await received(request, design, closing, "Before the answer.");
    await seedMessage(request, { sessionKey: closing.key, role: "assistant", content: "An answer in between." });
    for (let i = 1; i <= 6; i++) await received(request, design, closing, `Message ${i}. ${LONG}`);
    await resetPaneStore(request, [design.id, closing.id]);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await open(page, closing);

    const run = page.getByTestId("session-message-run");
    await expect(run).toHaveCount(1);
    await expect(run).toHaveAttribute("data-count", "6");
    await expect(run.getByTestId("session-message-open")).toHaveCount(1);
    await expect(run.getByTestId("session-message")).toHaveCount(3);
    expect(await linesOf(row(page, "Message 5."))).toBeCloseTo(2, 1);
    expect(await linesOf(row(page, "Message 6."))).toBeCloseTo(3, 1);
    await expect(row(page, "Before the answer.")).toBeVisible();
    await run.getByTestId("session-message-more").click();
    await expect(run.getByTestId("session-message")).toHaveCount(6);
  });

  test("only the first message back is a reply, also after a reload", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    const send = (id: string, message: string) => ({ kind: "tool", toolCall: { id, name: "mcp__topics__send_chat_message", args: { topic_id: design.id, message }, status: "success", startedAt: Date.now(), detail: { type: "agent_message", via: "send_chat_message", to: design.id, message, result: "Seen." } } });
    await received(request, design, closing, "Four are left.");
    await seedMessage(request, { sessionKey: closing.key, role: "assistant", content: "Told Design.", blocks: [send("first", "Taken, all four."), { kind: "text", text: "One more thing." }, send("next", "Redo the reference pictures."), { kind: "text", text: "Told Design." }] });
    await resetPaneStore(request, [closing.id]);
    await open(page, closing);
    for (const again of [false, true]) {
      if (again) { await page.reload(); await show(page, closing); }
      await expect(row(page, "Taken, all four.")).toHaveAttribute("data-what", "reply", { timeout: 30_000 });
      await expect(row(page, "Redo the reference pictures.")).toHaveAttribute("data-what", "request");
    }
  });

  test("an archived chat reopens, one that is gone offers no link", async ({ page, request }) => {
    const old = await chatOf(request, "Old menu");
    // An id no chat answers for, as after a restore from another machine.
    const gone: Chat = { id: "00000000-0000-4000-8000-000000000000", name: "Old tray", key: "" };
    const closing = await chatOf(request, "Closing");
    await received(request, old, closing, "Merged, it waits for the train.");
    await received(request, gone, closing, "Close it when you are done.");
    await seedMessage(request, { sessionKey: old.key, role: "assistant", content: "The old chat's last words." });
    await resetPaneStore(request, [closing.id]);
    await archiveTopic(request, old.id);
    await open(page, closing);

    const missing = row(page, "Close it when you are done.");
    await expect(missing.getByTestId("session-message-where")).toHaveText(/non c'è più|no longer exists/);
    await expect(missing.getByTestId("session-message-open")).toHaveCount(0);
    await expect(missing.getByTestId("session-message-name")).toHaveText(gone.name);
    const archived = row(page, "Merged, it waits for the train.");
    await expect(archived.getByTestId("session-message-where")).toHaveText(/archiviata|archived/);
    await archived.getByTestId("session-message-open").click();
    await expect(page.getByText("The old chat's last words.").first()).toBeVisible({ timeout: 20_000 });
  });

  test("everything is reached from the keyboard, and the menu holds the rest", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    await received(request, design, closing, LONG);
    await seedMessage(request, { sessionKey: design.key, role: "assistant", content: "Design's own words." });
    await resetPaneStore(request, [design.id, closing.id]);
    await open(page, closing);
    const long = row(page, "Two results.");
    await expect(long.getByTestId("session-message-toggle")).toBeVisible();

    const name = long.getByTestId("session-message-open");
    await name.hover();
    await expect(page.getByTestId("app-tooltip")).toContainText("Design");
    await page.mouse.move(0, 0);
    await name.focus();
    // Safari's Tab skips buttons unless Option is held: the same order, in both engines.
    await page.keyboard.press(page.context().browser()?.browserType().name() === "webkit" ? "Alt+Tab" : "Tab");
    await expect(long.getByTestId("session-message-toggle")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(long.getByTestId("session-message-toggle")).toHaveAttribute("aria-expanded", "true");

    await long.click({ button: "right", position: { x: 6, y: 6 } });
    const menu = page.getByTestId("session-message-menu");
    for (const id of ["open", "window", "copy-text", "copy-link", "copy-id"]) await expect(page.getByTestId(`session-message-menu-${id}`)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await name.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Design's own words.").first()).toBeVisible({ timeout: 20_000 });
  });

  test("the column says who wrote the last line", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const closing = await chatOf(request, "Closing");
    await received(request, design, closing, "Four touches left.");
    await resetPaneStore(request, [design.id, closing.id]);
    await page.setViewportSize({ width: 1440, height: 900 });
    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await open(page, design);
    // The last line is on the row while nobody has read it.
    await stageAttention(ws, attentionUpdated(`topic:${closing.id}`, { state: "finished", unread: 1 }));
    const line = page.getByTestId("topic-preview").filter({ hasText: "Four touches left." });
    await expect(line.first()).toContainText(new RegExp(`(Da|From) ${design.name}: Four touches left\\.`));
  });

  test("with a hundred of them no row changes height after it is drawn", async ({ page, request }) => {
    const design = await chatOf(request, "Design");
    const other = await chatOf(request, "Permissions");
    const closing = await chatOf(request, "Closing");
    // Two senders in turn: no run, a hundred rows.
    for (let i = 0; i < 100; i++) await received(request, i % 2 ? design : other, closing, `Row ${i}. ${i % 3 ? LONG : "Short."}`);
    await resetPaneStore(request, [closing.id]);
    // Read right after each paint: what is on screen, not a layout still being settled.
    await page.addInitScript(() => {
      const seen: Record<string, number[]> = {};
      (window as unknown as { __heights: typeof seen }).__heights = seen;
      const read = () => {
        for (const el of document.querySelectorAll<HTMLElement>('[data-testid="session-message"]')) {
          const box = el.getBoundingClientRect();
          if (!box.height) continue;
          const list = (seen[el.dataset.entry!] ??= []);
          if (Math.abs((list.at(-1) ?? -1) - box.height) > 0.5) list.push(box.height);
        }
        next();
      };
      const next = () => requestAnimationFrame(() => setTimeout(read, 0));
      next();
    });
    await open(page, closing);
    await expect(row(page, "Row 99.")).toBeVisible();
    for (let i = 0; i < 25; i++) { await page.mouse.move(700, 400); await page.mouse.wheel(0, -500); await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null)))); }
    const heights = await page.evaluate(() => (window as unknown as { __heights: Record<string, number[]> }).__heights);
    expect(Object.keys(heights).length).toBeGreaterThan(20);
    expect(Object.entries(heights).filter(([, h]) => h.length > 1)).toEqual([]);
  });
});
