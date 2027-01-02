/**
 * WHILE COMMANDS RUN, THE CHAT NEVER GOES BACK (CHAT-SCROLL-02).
 *
 * Reported on 27/12: "sometimes, while it runs commands, the scroll goes up
 * and down, bouncing". A command that lasts more than 5 s opens its body by
 * itself, swaps its tail for the whole output when it ends, and folds with its
 * group or its turn (CHAT-TOOL-03). For a reader at the bottom each of those steps moves
 * the whole transcript: up by the body, then down again, once per command.
 *
 * A real turn of the native runtime on a fake model (`fake-anthropic-api.ts`):
 * thirty real shells, silent, chatty and failing, with a line of text every
 * sixth: 0 to 1.4 s, and two of 6 s, whose bodies open. Every PAINTED frame (read after the paint, so a correction
 * made between layout and paint counts as the one frame it is) records the
 * scroll offset, the top of the prompt and the top of the live row.
 *
 * - At the bottom: the offset never goes back and the transcript never comes
 *   down, not by half a pixel, from the first command to the answer.
 * - Scrolled up: the row under the reader does not move at all.
 * - After a short answer: the room the commands left is gone as the turn ends,
 *   under the message's row, and then nothing moves.
 *
 * @covers CHAT-SCROLL-02
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTopic } from "./helpers/api-fixtures";
import { E2E_HOME } from "./helpers/test-server";
import { nativeRuntime, nativeTopic, openChat } from "./helpers/turn-end-sampler";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";

hermetic(test);
// The bodies open and close with their real animation: under reduced motion half of the bounce would not play.
test.use({ contextOptions: { reducedMotion: "no-preference" } });

const COMMANDS = 30;
/** What an agent runs all day, by length: instant, silent for a while, printing as it goes, printing a lot at the end, failing. */
const SHAPES = [
  "git status --short | head -3; echo clean",
  "sleep 0.9; echo done",
  "for i in 1 2 3 4 5 6; do echo \"checking file $i of the client\"; sleep 0.15; done",
  "sleep 0.5; for i in $(seq 1 40); do echo \"src/components/Row$i.tsx: ok\"; done",
  "sleep 0.4; echo 'error: missing module' >&2; exit 1",
  "for i in $(seq 1 14); do echo \"test $i passed in 0.0$i s\"; sleep 0.1; done",
];
/** Long enough for its body to open by itself: one that prints as it goes, one that says it all at the end. */
const LONG = ["for i in $(seq 1 12); do echo \"package $i built\"; sleep 0.5; done", "sleep 6; seq 1 40"];
/** The commands of the long run that take one of those: past the first rounds, where the transcript already overflows. */
const LONG_AT: Record<number, string> = { 10: LONG[0]!, 20: LONG[1]! };
const ROUNDS: FakeRound[] = [
  ...Array.from({ length: COMMANDS }, (_, i): FakeRound => ({
    ...(i % 6 === 5 ? { text: `Step ${i + 1} is done, the next one reads what it left.` } : {}),
    tools: [{ name: "bash", input: { command: LONG_AT[i] ?? SHAPES[i % SHAPES.length]! } }],
  })),
  { text: "STEADY-ANSWER every command ran.", holdMs: 4_000 },
];

/** An answer written a line at a time, for about ten seconds. */
const FLOW_ROUNDS: FakeRound[] = [{ textPieces: 160, pieceMs: 60, pieceFill: " of the answer, a line that adds its own height to the chat.\n\n" }];

const SHORT_ROUNDS: FakeRound[] = [
  ...[SHAPES[1]!, ...LONG].map((command): FakeRound => ({ tools: [{ name: "bash", input: { command } }] })),
  { text: "SHORT-ANSWER done.", holdMs: 2_500 },
];

interface Painted { t: number; top: number; height: number; view: number; prompt: number | null; live: number | null; foot: number; anchor: number | null }

/** Records every painted frame until `stop` is set; the read runs in a task queued from the frame, after its paint. */
async function startPainted(page: Page, anchor?: "middle"): Promise<void> {
  await page.evaluate((anchorAt) => {
    const w = window as unknown as { __painted: Painted[]; __stop: boolean };
    w.__painted = [];
    w.__stop = false;
    const el = document.querySelector<HTMLElement>('[data-testid="chat-message-list"]')!;
    const channel = new MessageChannel();
    let row: Element | null = null;
    if (anchorAt) {
      const box = el.getBoundingClientRect();
      row = [...el.querySelectorAll("[data-message-id]")].find((r) => r.getBoundingClientRect().bottom > box.top + box.height / 3) ?? null;
    }
    const t0 = performance.now();
    const topOf = (n: Element | null | undefined) => (n ? n.getBoundingClientRect().top : null);
    channel.port1.onmessage = () => {
      const prompts = el.querySelectorAll('[data-message-id][data-role="user"]');
      w.__painted.push({
        t: Math.round(performance.now() - t0),
        top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight,
        prompt: topOf(prompts[prompts.length - 1]),
        live: topOf(el.querySelector('[data-testid="message-meta-row"][data-live="true"]')),
        foot: (el.querySelector('[data-testid="virtuoso-item-list"]')?.nextElementSibling?.lastElementChild as HTMLElement | null)?.offsetHeight ?? 0,
        anchor: row?.isConnected ? topOf(row) : null,
      });
      if (!w.__stop) requestAnimationFrame(() => channel.port2.postMessage(0));
    };
    requestAnimationFrame(() => channel.port2.postMessage(0));
  }, anchor);
}

/** Until the frames recorded so far cover `ms` of painting. */
const paintedFor = (page: Page, ms: number) =>
  page.waitForFunction((span) => ((window as unknown as { __painted: Painted[] }).__painted.at(-1)?.t ?? 0) >= span, ms);

async function stopPainted(page: Page): Promise<Painted[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __painted: Painted[]; __stop: boolean };
    w.__stop = true;
    return w.__painted;
  });
}

/** No row of the transcript is live any more. */
const turnIsOver = async (page: Page) => (await page.locator('[data-testid="message-meta-row"][data-live="true"]').count()) === 0;

/** Two paints: a hand on the trackpad never sends its next step before the last one is on the screen. */
const twoPaints = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

/**
 * The steps of a series that go the wrong way, with where and by how much. One whole pixel is not a step: WebKit rounds
 * `scrollTop` and `scrollHeight` to it, and a last row 0.65 px shorter reads as 1.
 */
function backwards(frames: Painted[], of: (f: Painted) => number | null, wrong: 1 | -1, slack = 1) {
  const steps: Array<{ t: number; px: number }> = [];
  let prev: number | null = null;
  for (const f of frames) {
    const v = of(f);
    if (v !== null && prev !== null && (v - prev) * wrong > slack) steps.push({ t: f.t, px: Math.round((v - prev) * 10) / 10 });
    prev = v;
  }
  return steps;
}

const sum = (steps: Array<{ px: number }>) => Math.round(steps.reduce((n, s) => n + Math.abs(s.px), 0));

/** The raw frames, for the before and after numbers of a review. */
function keep(name: string, frames: Painted[]) {
  const dir = process.env.STEADY_OUT;
  if (dir) writeFileSync(join(dir, `${name}.json`), JSON.stringify(frames));
}

let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
let workspace = "";

test.describe("the transcript holds still while commands run", () => {
  test.describe.configure({ timeout: 150_000 });

  test.beforeAll(async () => {
    fake = await startFakeAnthropic({ steady: ROUNDS, short: SHORT_ROUNDS, flow: FLOW_ROUNDS });
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "chat-steady-"));
    expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    await nativeRuntime({ on: false }).catch(() => {});
    undoFake?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  for (const size of [{ name: "desktop", width: 1024, height: 760 }, { name: "narrow", width: 430, height: 800 }]) {
    test(`${COMMANDS} commands at the bottom of a ${size.name} chat: nothing goes back`, async ({ page, request, chatPage }, info) => {
      await page.setViewportSize(size);
      const topic = await nativeTopic(request, "Reads the client and runs its checks");
      await openChat(page, topic.name);
      await chatPage.sendMessage("SCEN:steady go");
      await expect(page.getByTestId("chat-streaming-indicator")).toBeVisible({ timeout: 15_000 });
      // The send itself brings the view down: measured from its first command on.
      await expect(page.locator('[data-testid^="tool-call-row-"]').last()).toBeVisible({ timeout: 15_000 });
      await startPainted(page);
      await expect(page.getByText("STEADY-ANSWER")).toBeVisible({ timeout: 110_000 });
      const frames = await stopPainted(page);
      keep(`${info.project.name}-${size.name}`, frames);
      const scroll = backwards(frames, (f) => f.top, -1);
      const prompt = backwards(frames, (f) => f.prompt, 1);
      // The status row follows the output that pushes it, and output can be painted one frame before the pin:
      // a whole pixel of rounding, or one new row (22 px) for one frame. A command that closes moved it by 100-240 px.
      // Read from the list's foot, the room under the composer and under a notice standing on it: on a phone a notice
      // comes up during the first command and the chat makes 69 px of room for it, once, on main too. The row does not move.
      const live = backwards(frames, (f) => (f.live === null ? null : f.live + f.foot), -1, 24);
      const gap = Math.max(...frames.map((f) => f.height - f.top - f.view));
      const report = `STEADY ${info.project.name} ${size.name}: ${frames.length} frames, scroll back ${scroll.length} (${sum(scroll)} px), transcript down ${prompt.length} (${sum(prompt)} px), live row up ${live.length} (${sum(live)} px), furthest from the bottom ${gap.toFixed(1)} px`;
      console.log(report, JSON.stringify(scroll.slice(0, 12)));
      // Enough painting to have seen every command, not a speed: a slow runner's WebKit drew 289, 296 and 294 still frames and fell on 300.
      expect(frames.length, report).toBeGreaterThan(COMMANDS * 5);
      expect(Math.min(...frames.map((f) => f.foot)), "the list has its foot").toBeGreaterThan(0);
      expect(scroll, report).toEqual([]);
      expect(prompt, report).toEqual([]);
      expect(live, report).toEqual([]);
      await deleteTopic(request, topic.id).catch(() => {});
    });
  }

  test("a short answer: the room its commands left is gone at the end of the turn", async ({ page, request, chatPage }, info) => {
    await page.setViewportSize({ width: 1024, height: 760 });
    const topic = await nativeTopic(request, "Runs three checks and answers in a line");
    await openChat(page, topic.name);
    await chatPage.sendMessage("SCEN:short go");
    await expect(page.getByText("SHORT-ANSWER")).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid="message-meta-row"][data-live="true"]')).toHaveCount(0, { timeout: 30_000 });
    const list = page.getByTestId("chat-message-list");
    const room = () => list.evaluate((el) => {
      const content = [...el.querySelectorAll<HTMLElement>(".message-content")].at(-1)!;
      return Math.round(content.parentElement!.getBoundingClientRect().bottom - content.getBoundingClientRect().bottom);
    });
    await expect.poll(room).toBeLessThanOrEqual(8);
    // The movement that closes it is over: from here nothing moves.
    await startPainted(page);
    await paintedFor(page, 1_500);
    const still = await stopPainted(page);
    const report = `STEADY ${info.project.name} short: ${await room()} px of room under the answer`;
    console.log(report);
    expect(new Set(still.slice(-30).map((f) => f.prompt)).size, report).toBe(1);
    await deleteTopic(request, topic.id).catch(() => {});
  });

  // A finger on a trackpad starts with steps of a pixel or three, and the room the commands leave below the last row
  // goes away by as much as the reader climbs: both read as "back at the bottom", and the next command took the view down.
  for (const step of [3, 20]) {
    test(`a reader at the bottom who goes up ${step} px at a time while commands run is never pulled back`, async ({ page, request, chatPage }, info) => {
      await page.setViewportSize({ width: 1024, height: 760 });
      const topic = await nativeTopic(request, `Reads the client while I climb by ${step}`);
      await openChat(page, topic.name);
      const sentAt = Date.now();
      await chatPage.sendMessage("SCEN:steady go");
      // Enough commands for the transcript to overflow and to have left room below its last row.
      await expect.poll(() => fake!.requests.filter((r) => r.at > sentAt && r.scen === "steady" && r.round >= 9).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
      const list = page.getByTestId("chat-message-list");
      await list.hover();
      const target = Math.min(40 * step, await list.evaluate((el) => el.scrollTop));
      expect(target, "there is room to climb").toBeGreaterThan(50);
      await startPainted(page);
      for (let i = 0; i < 40; i++) {
        await page.mouse.wheel(0, -step);
        await twoPaints(page);
      }
      // Two more commands under a reader who has stopped, or the last round on a machine that climbs slowly.
      const round = Math.max(...fake!.requests.filter((r) => r.at > sentAt && r.scen === "steady").map((r) => r.round));
      await expect.poll(() => fake!.requests.some((r) => r.at > sentAt && r.scen === "steady" && r.round >= Math.min(round + 2, COMMANDS)), { timeout: 60_000 }).toBe(true);
      const frames = await stopPainted(page);
      keep(`${info.project.name}-climb-${step}`, frames);
      // Two pixels are not a pull: WebKit rounds the offset, and one of a step is what the defect gave back.
      const back = backwards(frames, (f) => f.top, 1, 2);
      const up = frames[0]!.top - frames.at(-1)!.top;
      const report = `STEADY ${info.project.name} climb ${step}: ${frames.length} frames, up ${Math.round(up)} of ${Math.round(target)} px, pulled back ${back.length} times (${sum(back)} px)`;
      console.log(report, JSON.stringify(back.slice(0, 8)));
      expect(back, report).toEqual([]);
      expect(up, report).toBeGreaterThanOrEqual(target * 0.9);
      await deleteTopic(request, topic.id).catch(() => {});
    });
  }

  // The same start of a trackpad while an answer is being written: every piece of it pins the view, so a reader handed
  // back to the bottom at each step never leaves it.
  test("a reader who goes up 2 px at a time while an answer is being written gets away from the bottom", async ({ page, request, chatPage }, info) => {
    await page.setViewportSize({ width: 1024, height: 760 });
    const topic = await nativeTopic(request, "Writes a long answer while I climb");
    await openChat(page, topic.name);
    await chatPage.sendMessage("SCEN:flow go");
    const list = page.getByTestId("chat-message-list");
    const height = () => list.evaluate((el) => el.scrollHeight);
    const start = await height();
    await expect.poll(height, { timeout: 30_000 }).toBeGreaterThan(start + 300);
    await list.hover();
    await startPainted(page, "middle");
    for (let i = 0; i < 60; i++) {
      await page.mouse.wheel(0, -2);
      await twoPaints(page);
    }
    // The answer goes on under a reader who has stopped, or ends on a machine that climbs slowly: `grown` says it was being written.
    const stopped = await height();
    await expect.poll(async () => await turnIsOver(page) || await height() > stopped + 300, { timeout: 30_000 }).toBe(true);
    const all = await stopPainted(page);
    keep(`${info.project.name}-climb-flow-${info.repeatEachIndex}`, all);
    // What the reader sees: the row they had in the middle comes down by as much as they climb. The offset says less: rows
    // measured above the view change it and nothing moves. From the first step on: until then the view follows the answer.
    const first = all.findIndex((f, i) => i > 0 && f.anchor !== null && all[i - 1]!.anchor !== null && f.anchor - all[i - 1]!.anchor! >= 1);
    const frames = all.slice(Math.max(first, 0));
    const back = backwards(frames, (f) => f.anchor, -1, 2);
    const seen = frames.map((f) => f.anchor).filter((v): v is number => v !== null);
    const up = seen.at(-1)! - seen[0]!;
    const grown = frames.at(-1)!.height - frames[0]!.height;
    const report = `STEADY ${info.project.name} climb in an answer: ${frames.length} of ${all.length} frames, answer ${Math.round(grown)} px longer, row down ${Math.round(up)} of 120 px, offset ${Math.round(frames[0]!.top)} to ${Math.round(frames.at(-1)!.top)}, pulled back ${back.length} times (${sum(back)} px)`;
    console.log(report, JSON.stringify(back.slice(0, 8)));
    expect(first, report).toBeGreaterThan(0);
    expect(grown, "the answer was being written").toBeGreaterThan(100);
    expect(back, report).toEqual([]);
    expect(up, report).toBeGreaterThanOrEqual(100);
    expect(up, report).toBeLessThanOrEqual(140);
    await deleteTopic(request, topic.id).catch(() => {});
  });

  // Room turned into empty space below the last row without a limit took 58% of the view after an answer to a question (28/12): the last row stays in the lower half.
  test("an answer to a question after thirty commands watched live leaves the last row in the lower half", async ({ page, request, chatPage }, info) => {
    await page.setViewportSize({ width: 1024, height: 760 });
    const topic = await nativeTopic(request, "Runs its checks and then asks me");
    const { sessionKey } = await (await request.get(`/api/topics/${topic.id}`)).json().then((t) => t.topic ?? t) as { sessionKey: string };
    await openChat(page, topic.name);
    await chatPage.sendMessage("SCEN:steady go");
    await expect(page.getByText("STEADY-ANSWER")).toBeVisible({ timeout: 110_000 });
    await expect(page.locator('[data-testid="message-meta-row"][data-live="true"]')).toHaveCount(0, { timeout: 30_000 });
    const posed = await request.post(`/api/sessions/${encodeURIComponent(sessionKey)}/open-questions`, {
      data: { class: "decision", question: "Shall I move the old conversations?", options: [{ label: "Yes", recommended: true }, { label: "No" }] },
    });
    expect(posed.status()).toBe(201);
    const other = page.getByTestId("open-question-other").first();
    await expect(other).toBeVisible({ timeout: 10_000 });
    await other.fill("SCEN:short go");
    // The question has finished pushing the transcript: two readings in a row find the last row in the same place.
    const lastRow = () => page.getByTestId("chat-message-list").evaluate((el) => Math.round(el.querySelector('[data-testid="virtuoso-item-list"]')?.lastElementChild?.getBoundingClientRect().bottom ?? 0));
    let was = -1;
    await expect.poll(async () => { const now = await lastRow(); const still = now === was; was = now; return still; }, { intervals: [300], timeout: 10_000 }).toBe(true);
    // Every painted frame: how much of the view, from its top, still has a row in it.
    await page.evaluate(() => {
      const w = window as unknown as { __filled: number[]; __stop: boolean };
      w.__filled = [];
      w.__stop = false;
      const el = document.querySelector<HTMLElement>('[data-testid="chat-message-list"]')!;
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        const box = el.getBoundingClientRect();
        const last = el.querySelector('[data-testid="virtuoso-item-list"]')?.lastElementChild?.getBoundingClientRect();
        w.__filled.push(last ? Math.round(last.bottom - box.top) : 0);
        if (!w.__stop) requestAnimationFrame(() => channel.port2.postMessage(0));
      };
      requestAnimationFrame(() => channel.port2.postMessage(0));
    });
    await other.press("Enter");
    // The whole of the next turn: its commands, its answer, its end.
    await expect(page.getByText("SHORT-ANSWER")).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('[data-testid="message-meta-row"][data-live="true"]')).toHaveCount(0, { timeout: 30_000 });
    await page.screenshot({ path: info.outputPath("after-answer.png") });
    const { filled, view } = await page.evaluate(() => {
      const w = window as unknown as { __filled: number[]; __stop: boolean };
      w.__stop = true;
      return { filled: w.__filled, view: document.querySelector('[data-testid="chat-message-list"]')!.clientHeight };
    });
    const least = Math.min(...filled);
    const report = `STEADY ${info.project.name} answer: ${filled.length} frames, last row ends ${least}..${Math.max(...filled)} px down a view of ${view}, ${filled.filter((px) => px < view / 2).length} frames more than half empty`;
    console.log(report);
    expect(filled.length, report).toBeGreaterThan(5);
    expect(least, report).toBeGreaterThanOrEqual(view / 2);
    await deleteTopic(request, topic.id).catch(() => {});
  });

  test(`${COMMANDS} commands under a reader who scrolled up: the view does not move`, async ({ page, request, chatPage }, info) => {
    await page.setViewportSize({ width: 1024, height: 760 });
    const topic = await nativeTopic(request, "Reads the client while I read above");
    await openChat(page, topic.name);
    const sentAt = Date.now();
    await chatPage.sendMessage("SCEN:steady go");
    await expect(page.locator('[data-testid^="tool-call-row-"]').last()).toBeVisible({ timeout: 15_000 });
    const list = page.getByTestId("chat-message-list");
    await list.hover();
    await page.mouse.wheel(0, -700);
    // The wheel has landed when two reads in a row, away from the bottom, are the same.
    let before = -1;
    await expect.poll(async () => {
      const now = await list.evaluate((el) => (el.scrollHeight - el.scrollTop - el.clientHeight > 200 ? el.scrollTop : -1));
      const still = now >= 0 && now === before;
      before = now;
      return still;
    }, { intervals: [150] }).toBe(true);
    await startPainted(page, "middle");
    await expect.poll(() => fake!.requests.filter((r) => r.at > sentAt && r.scen === "steady" && r.round >= COMMANDS).length, { timeout: 110_000 }).toBeGreaterThanOrEqual(1);
    const frames = await stopPainted(page);
    keep(`${info.project.name}-reader`, frames);
    const tops = frames.map((f) => f.top);
    const rows = frames.map((f) => f.anchor).filter((v): v is number => v !== null);
    const report = `STEADY ${info.project.name} reader: ${frames.length} frames, offset ${Math.min(...tops)}..${Math.max(...tops)}, row spread ${(Math.max(...rows) - Math.min(...rows)).toFixed(2)} px`;
    console.log(report);
    expect(rows.length, report).toBe(frames.length);
    expect(Math.max(...tops) - Math.min(...tops), report).toBeLessThanOrEqual(0.5);
    expect(Math.max(...rows) - Math.min(...rows), report).toBeLessThanOrEqual(0.5);
    await deleteTopic(request, topic.id).catch(() => {});
  });
});
