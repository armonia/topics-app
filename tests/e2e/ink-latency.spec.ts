/**
 * ink-latency.spec.ts — CLICK → INK on the three most frequent gestures.
 *
 * WHAT IT MEASURES. For each gesture, the milliseconds between the input event
 * and the first frame that has PAINTED the answer:
 *
 *   card    open a board card    → the card's title is readable in the drawer
 *   tab     switch pane tab      → the other chat's own message is readable
 *   send    send a chat message  → the sent message is readable in the list
 *
 * And, in a test of its own because it needs its own tabs:
 *
 *   chat-long  open a chat of 1,300 messages and 3 MB of steps that nobody
 *              opened yet → its last message is readable
 *
 * Each target is CONTENT, never a container. A tab switch that reveals an empty
 * box is not a tab switch the user got an answer from, and this app keeps
 * background panes mounted under `display:none` — so a container-shaped target
 * would report the reveal of a box that was already laid out and call it zero.
 * The mechanics (why `event.timeStamp`, why the frame AFTER the DOM is ready,
 * what counts as painted) live in `helpers/ink.ts`.
 *
 * A FOURTH CHECK is not a gesture: what ONE streamed chunk costs on a short
 * message and on a long one (STREAMB-04). It is counted in work (components
 * rendered, characters handed to the markdown parser; `helpers/stream-work-probe.ts`)
 * and not in milliseconds, because a ratio of work is the same on every machine
 * and a time is not. Parsing the whole message for every token makes the long
 * one cost as many times more as it is longer.
 *
 * THIS FILE DOES NOT JUDGE. It measures, writes `test-results/ink-latency.json`
 * and asserts only that the HARNESS worked — every gesture produced a real,
 * positive number. The threshold lives in exactly one place,
 * `tests/e2e/ink-budget.json`, and exactly one thing compares against it:
 * `scripts/check-ink-latency.ts`. Two judges reading the same number is how a
 * budget ends up with two values.
 *
 * INK_STALL_MS blocks the main thread on every gesture (see `installInkStall`).
 * It is the falsification lever: it makes the app genuinely slow, so the gate
 * can be seen going red for the reason it exists rather than because a
 * comparison operator was checked against an invented number.
 *
 * @covers PERF-02, STREAMB-04
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { installInkStall, measureInk, median, type InkSample } from "./helpers/ink";
import { seedMessage } from "./helpers/seed-messages";
import { beginChunk, endChunk, installStreamWorkProbe } from "./helpers/stream-work-probe";
import { E2E_BASE } from "./helpers/test-server";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpRoot } from "./helpers/test-server";

hermetic(test);

/** Ad-hoc board id: the general board aggregates every board, on disk or not (BOARD-07). */
const BOARD_ID = boardIdFor(`${canonicalTmpRoot()}/e2e-inkbench-latency`);
/** Samples per gesture. Odd, so the median is a measured value and not the average of two. */
const SAMPLES = 5;
/** Main-thread stall injected on every gesture — the falsification lever. */
const STALL_MS = Number(process.env.INK_STALL_MS ?? 0);

const OUT_PATH = resolve(__dirname, "../../test-results/ink-latency.json");

/** One message size in the stream check: the work of each chunk, and its median. */
interface StreamSize {
  messageChars: number;
  parsedChars: number[];
  fibers: number[];
  parsedCharsMedian: number;
  fibersMedian: number;
}

interface Measured {
  samples: number[];
  /** Frames observed per sample. Many frames = the app was late; few = the thread was blocked. */
  frames: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
}

const stamp = Date.now();
let topicA: { id: string; name: string };
let topicB: { id: string; name: string };
const seededA = `ink-seed-A-${stamp}`;
const seededB = `ink-seed-B-${stamp}`;
const cardIds: string[] = [];
const cardTitles: string[] = [];

test.describe("INK — click → ink on the three most frequent gestures", () => {
  test.describe.configure({ timeout: 180_000 });

  test.beforeAll(async ({ request }) => {
    topicA = await createTopic(request, `E2E-Ink-A-${stamp}`);
    topicB = await createTopic(request, `E2E-Ink-B-${stamp}`);
    // Both chats start with content, and that is a measurement decision, not
    // convenience. An EMPTY chat pays a one-off cost the moment its list stops
    // being empty: react-virtuoso mounts, applies `initialTopMostItemIndex` and
    // keeps `div[data-virtuoso-item-list]` at `visibility:hidden` until the
    // opening scroll settles. Measured here: the very first message sent into an
    // empty chat is in the DOM at ~22ms and only becomes VISIBLE at ~196ms (24
    // frames), while every later message paints in ~13ms. That is a real cost
    // and it is written down, but it belongs to "a chat opens for the first
    // time", not to "send a message" — averaging it in would hide a 15x
    // regression in the gesture behind one outlier that never changes.
    // `topic:<first 8 chars>` — the session key the server and the client agree
    // on. Seeding under the full uuid writes a session nobody reads.
    await seedMessage(request, { sessionKey: sessionKeyOf(topicA.id), role: "user", content: seededA });
    await seedMessage(request, { sessionKey: sessionKeyOf(topicB.id), role: "user", content: seededB });
    for (let i = 0; i < SAMPLES; i++) {
      const text = `Ink card ${i} ${stamp}`;
      await ensureBoardProject(request, BOARD_ID);
      const res = await request.post(`${E2E_BASE}/api/boards/${BOARD_ID}/tasks`, {
        data: { text, status: "todo" },
      });
      expect(res.ok(), "the board API refused to seed a card").toBe(true);
      cardIds.push(((await res.json()) as { id: string }).id);
      cardTitles.push(text);
    }
  });

  test.afterAll(async ({ request }) => {
    for (const id of cardIds) await deleteTask(request, BOARD_ID, id).catch(() => {});
    for (const t of [topicA, topicB]) if (t) await deleteTopic(request, t.id).catch(() => {});
  });

  test("measures card open, tab switch and message send", async ({ page }, testInfo) => {
    // The workspace is EXACTLY these three tabs: the general board plus two
    // chats. Anything an earlier spec left open would be one more pane to keep
    // resident and would turn the tab number into a measurement of the leftovers.
    await resetPaneStore(page.request, [topicA.id, topicB.id, "__board__"]);
    await page.goto("/");
    await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 20_000 });
    if (STALL_MS > 0) await installInkStall(page, STALL_MS);

    const result: Record<string, Measured> = {};
    const record = (key: string, samples: InkSample[]) => {
      const ms = samples.map((s) => s.ms);
      result[key] = {
        samples: ms.map(round1),
        frames: samples.map((s) => s.frames),
        medianMs: round1(median(ms)),
        minMs: round1(Math.min(...ms)),
        maxMs: round1(Math.max(...ms)),
      };
    };

    // ---------------------------------------------------------------- card --
    await page.locator('[data-pane-id="__board__"]').first().click();
    const board = page.getByTestId("kanban-board");
    await expect(board).toBeVisible({ timeout: 20_000 });
    await expect(board.getByText(cardTitles[0])).toBeVisible({ timeout: 20_000 });

    const drawer = page.getByTestId("task-detail-drawer");
    const cardSamples: InkSample[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      cardSamples.push(
        await measureInk(page, {
          gesture: "pointerdown",
          // The drawer mounts a skeleton while it fetches the task, so the drawer
          // being present is not the answer — the title being readable is.
          target: { selector: '[data-testid="task-detail-drawer"]', text: cardTitles[i] },
          act: () => page.locator(`[data-task-card="${cardIds[i]}"]`).click(),
        }),
      );
      // Closed between samples so every sample measures the same thing: a drawer
      // opening from nothing, not a drawer swapping its contents.
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0, { timeout: 10_000 });
    }
    record("card", cardSamples);

    // ----------------------------------------------------------------- tab --
    const panelOf = (name: string) => `[data-testid="chat-panel"][aria-label="${name} panel"]`;
    const contentOf = (name: string) => `${panelOf(name)} [data-message-id]`;
    // Untimed warm-up over BOTH chats, and that is a measurement decision.
    //
    // Landing on A alone left the first measured sample as the first time B was
    // ever opened, and opening a chat for the first time is a DIFFERENT and much
    // more expensive thing than switching between two open ones (it fetches
    // history). The never-opened gesture is gated on its own as `topic-fresh`
    // in ink-scale.spec.ts, so this warm-up keeps `tab` a pure switch.
    //
    // Averaging that in is the mistake this file already refuses to make for
    // `send` (see the note in `beforeAll`): one outlier that never changes would
    // sit inside the max forever and hide a real 15x regression behind it. So
    // both panes are opened untimed, and "tab" measures tab switching.
    for (const t of [topicA, topicB, topicA]) {
      await page.locator(`[data-pane-id="${t.id}"]`).first().click();
      await expect(page.locator(contentOf(t.name)).first()).toBeVisible({ timeout: 20_000 });
    }

    const tabSamples: InkSample[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const to = i % 2 === 0 ? topicB : topicA;
      tabSamples.push(
        await measureInk(page, {
          gesture: "pointerdown",
          target: { selector: contentOf(to.name), text: to === topicA ? seededA : seededB },
          act: () => page.locator(`[data-pane-id="${to.id}"]`).first().click(),
        }),
      );
    }
    record("tab", tabSamples);

    // ---------------------------------------------------------------- send --
    // Land on A and write into A's composer: every resident pane carries its own
    // textarea, so the locator is scoped by the topic's own aria-label.
    await page.locator(`[data-pane-id="${topicA.id}"]`).first().click();
    const panelA = page.locator(panelOf(topicA.name)).first();
    await expect(panelA).toBeVisible({ timeout: 20_000 });
    const composer = panelA.getByRole("textbox", { name: `Campo del messaggio per ${topicA.name}` });
    await expect(composer).toBeVisible({ timeout: 20_000 });

    const sendSamples: InkSample[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const text = `ink-send-${i}-${stamp}`;
      // Typed BEFORE arming: `fill` sets the value without a keydown, but the
      // interval must start at the Enter that sends, not at the typing.
      await composer.fill(text);
      // The session must be IDLE, and the composer is the one that says so: with
      // a turn still in flight the button reads "queue" and Enter parks the text
      // in the outbound queue instead of sending it — by design
      // (composerAction.ts). The bubble then appears when the PREVIOUS turn ends,
      // so the number would be the length of somebody else's turn. Measured
      // before this wait: 194ms and 538ms on the two samples that landed on a
      // live turn, ~13ms on the three that did not.
      await expect(panelA.locator('[data-composer-action="send"]')).toBeVisible({ timeout: 60_000 });
      sendSamples.push(
        await measureInk(page, {
          gesture: "keydown",
          target: { selector: contentOf(topicA.name), text },
          act: () => composer.press("Enter"),
        }),
      );
    }
    record("send", sendSamples);

    // ------------------------------------------------------------- deliver --
    writeResult({
      $schema: "ink-latency-v1",
      measuredAt: new Date().toISOString(),
      samplesPerGesture: SAMPLES,
      stallMs: STALL_MS,
      gestures: result,
    });
    testInfo.annotations.push({
      type: "ink",
      description: Object.entries(result)
        .map(([k, v]) => `${k} ${v.medianMs}ms (min ${v.minMs} / max ${v.maxMs})`)
        .join(" · "),
    });

    // Harness sanity ONLY — the budget is judged by scripts/check-ink-latency.ts.
    // A zero here would mean the probe fired before the app did anything, which is
    // the one result a latency measurement must never be allowed to report as success.
    for (const [key, value] of Object.entries(result)) {
      expect(value.samples, `${key}: wrong number of samples`).toHaveLength(SAMPLES);
      expect(value.minMs, `${key}: a sample measured <= 0ms — the probe is lying`).toBeGreaterThan(0);
    }
  });
});

/**
 * The result file is written by three tests, so each one MERGES its part into
 * what the others left, gesture by gesture: they have no order.
 */
function writeResult(part: Record<string, unknown>): void {
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(readFileSync(OUT_PATH, "utf8")) as Record<string, unknown>;
  } catch {
    // First part of the run: nothing to merge into.
  }
  mkdirSync(resolve(__dirname, "../../test-results"), { recursive: true });
  const gestures = { ...(current.gestures as object | undefined), ...(part.gestures as object | undefined) };
  writeFileSync(OUT_PATH, `${JSON.stringify({ ...current, ...part, gestures }, null, 2)}\n`);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** The chat session key of a topic: `topic:` + the first 8 chars of its id. */
function sessionKeyOf(topicId: string): string {
  return `topic:${topicId.slice(0, 8)}`;
}

// --------------------------------------------------------------- chat-long --

/** A chat somebody worked in for weeks: half of it is the person's. */
const LONG_MESSAGES = 1_300;
/** What the agent did in that chat, spread over its answers. */
const LONG_STEP_BYTES = 3_000_000;

/** The last message is the target: it is what a person looks for in a chat they open. */
const longLast = (topic: { id: string }) => `ink-long-last-${topic.id}`;

async function seedLongChat(request: APIRequestContext, topic: { id: string }): Promise<void> {
  const sessionKey = sessionKeyOf(topic.id);
  const idOf = (n: number) => `ink-long-${topic.id}-${n}`;
  const stepChars = Math.ceil(LONG_STEP_BYTES / (LONG_MESSAGES / 2));
  const result = "the server reads a row of the page ".repeat(Math.ceil(stepChars / 35)).slice(0, stepChars);
  const seedOne = (n: number) => {
    const person = n % 2 === 0;
    const content = n === LONG_MESSAGES - 1 ? longLast(topic) : `Message ${n}: ${"lorem ipsum dolor sit amet ".repeat(person ? 6 : 20)}`;
    return seedMessage(request, {
      sessionKey,
      role: person ? "user" : "assistant",
      content,
      id: idOf(n),
      parentId: n === 0 ? null : idOf(n - 1),
      sortOrder: n,
      ...(person
        ? {}
        : {
            blocks: [
              { kind: "tool", toolCall: { id: `${idOf(n)}-t`, name: "Bash", args: { command: "ls" }, status: "success", result, startedAt: 1, endedAt: 9 } },
              { kind: "text", text: content },
            ],
          }),
    });
  };
  // One at a time: `parent_id` is a foreign key, a row may not name one that is not there.
  for (let n = 0; n < LONG_MESSAGES; n++) await seedOne(n);
}

test.describe("INK: click to ink on a long chat", () => {
  test.describe.configure({ timeout: 600_000 });

  test("measures the opening of a chat of 1,300 messages", async ({ page, request }) => {
    const created: { id: string; name: string }[] = [];
    try {
      const home = await createTopic(request, `Ink-Long-Home-${stamp}`);
      created.push(home);
      await seedMessage(request, { sessionKey: sessionKeyOf(home.id), role: "user", content: `ink-long-home-${stamp}` });
      // One chat per sample: the second time a chat is opened it comes from this device.
      const long: { id: string; name: string }[] = [];
      for (let i = 0; i < SAMPLES; i++) {
        const topic = await createTopic(request, `Ink-Long-${i}-${stamp}`);
        created.push(topic);
        long.push(topic);
      }
      await Promise.all(long.map((topic) => seedLongChat(request, topic)));
      const seeded = await request.post(`${E2E_BASE}/api/history/${encodeURIComponent(sessionKeyOf(long[0]!.id))}`, { data: { limit: 1 } });
      expect(((await seeded.json()) as { total: number }).total, "the long chat is not as long as it was seeded").toBe(LONG_MESSAGES);

      await resetPaneStore(request, created.map((t) => t.id));
      await page.goto("/");
      await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 30_000 });
      if (STALL_MS > 0) await installInkStall(page, STALL_MS);
      const tab = (id: string) => page.locator(`[data-pane-id="${id}"]`).first();
      await tab(home.id).click();
      await expect(page.getByText(`ink-long-home-${stamp}`).first()).toBeVisible({ timeout: 30_000 });

      const samples: InkSample[] = [];
      for (const topic of long) {
        const panel = `[data-testid="chat-panel"][aria-label="${topic.name} panel"]`;
        samples.push(
          await measureInk(page, {
            gesture: "pointerdown",
            target: { selector: `${panel} [data-message-id], ${panel} [data-preview-tail]`, text: longLast(topic) },
            act: () => tab(topic.id).click(),
          }),
        );
      }
      const ms = samples.map((s) => s.ms);
      const measured: Measured = {
        samples: ms.map(round1),
        frames: samples.map((s) => s.frames),
        medianMs: round1(median(ms)),
        minMs: round1(Math.min(...ms)),
        maxMs: round1(Math.max(...ms)),
      };
      writeResult({ gestures: { "chat-long": measured } });
      expect(measured.minMs, "chat-long: a sample measured <= 0ms, the probe is lying").toBeGreaterThan(0);
    } finally {
      for (const t of created) await deleteTopic(request, t.id).catch(() => {});
    }
  });
});

// ------------------------------------------------------------------ stream --

/** Characters in one streamed chunk, as a model sends a few tokens. */
const CHUNK_CHARS = 80;
/** Chunks counted on each message size. Odd, so the median is a measured value. */
const STREAM_SAMPLES = 15;
/** One paragraph of the message, blank line included. */
const UNIT_CHARS = 300;
/**
 * The two sizes, both ending half a block into a new one. The message is made
 * of identical paragraphs and a block is four of them (1200 characters), so
 * both sizes sit at the same place in the same block when the chunks start:
 * what the chunks cost differs by what the CLIENT does with the length of the
 * message, and by nothing in the text. Sizes that did not share that place
 * would measure where the chunks fall in their blocks instead.
 */
const SMALL_MESSAGE_CHARS = 4 * 1200 + 600;
const LARGE_MESSAGE_CHARS = 54 * 1200 + 600;

/** Plain paragraphs: no mark a half-typed token could change, and one distinct label each. */
function streamText(chars: number): string {
  let text = "";
  for (let n = 0; text.length < chars; n++) {
    const head = `Section P${String(n).padStart(4, "0")} `;
    text += `${(head + "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(8)).slice(0, UNIT_CHARS - 2)}\n\n`;
  }
  return text.slice(0, chars);
}

test.describe("INK — what one streamed chunk costs", () => {
  test.describe.configure({ timeout: 240_000 });

  test("a chunk costs the same work on a short message and on a long one", async ({ page, request }) => {
    const stampNow = Date.now();
    const topics = [
      await createTopic(request, `E2E-Stream-Short-${stampNow}`),
      await createTopic(request, `E2E-Stream-Long-${stampNow}`),
    ];
    try {
      await resetPaneStore(request, topics.map((t) => t.id));
      const ws = await interceptWebSocket(page);
      await installStreamWorkProbe(page);
      await goToApp(page);
      await page.keyboard.press("Escape");

      const small = await measureStream(page, ws, topics[0]!, SMALL_MESSAGE_CHARS);
      const large = await measureStream(page, ws, topics[1]!, LARGE_MESSAGE_CHARS);
      const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) / 100 : 0);

      writeResult({
        stream: {
          chunkChars: CHUNK_CHARS,
          small,
          large,
          parsedRatio: ratio(large.parsedCharsMedian, small.parsedCharsMedian),
          fiberRatio: ratio(large.fibersMedian, small.fibersMedian),
        },
      });

      // Harness sanity ONLY: a chunk that made React do nothing means the probe
      // was not watching, and a ratio of two zeroes is not a flat cost.
      for (const size of [small, large]) {
        expect(size.fibersMedian, "a chunk rendered no component: the probe is not seeing React").toBeGreaterThan(0);
        expect(size.parsedCharsMedian, "a chunk parsed no markdown: the probe is not seeing the parser").toBeGreaterThan(0);
      }
    } finally {
      for (const t of topics) await deleteTopic(request, t.id).catch(() => {});
    }
  });
});

/** One live message of `chars` characters, then the work of the next `STREAM_SAMPLES` chunks. */
async function measureStream(
  page: Page,
  ws: { send(data: Record<string, unknown> & { type: string }): void },
  topic: { id: string; name: string },
  chars: number,
): Promise<StreamSize> {
  await openTopic(page, new RegExp(topic.name));
  const sessionKey = sessionKeyOf(topic.id);
  const messageId = `ink-stream-${chars}-${Date.now()}`;
  const frame = (content: string) => ws.send({ type: "stream:content_chunk", sessionKey, topicId: topic.id, content });
  const bubble = page.locator(`[data-testid="chat-message"][data-message-id="${messageId}"]`);

  ws.send({ type: "stream:start", sessionKey, topicId: topic.id, messageId });
  await expect(bubble).toHaveCount(1, { timeout: 30_000 });

  // The message so far, in big chunks. Its last characters are a label that
  // exists nowhere else, so that seeing it painted means the whole of it landed.
  const text = streamText(chars + STREAM_SAMPLES * CHUNK_CHARS);
  const built = `${text.slice(0, chars - 8)}ZZBUILD0`;
  for (let at = 0; at < built.length; at += 3000) frame(built.slice(at, at + 3000));
  await expect(bubble).toContainText("ZZBUILD0", { timeout: 60_000 });

  const parsedChars: number[] = [];
  const fibers: number[] = [];
  for (let i = 0; i < STREAM_SAMPLES; i++) {
    const label = `ZC${String(i).padStart(4, "0")}`;
    const from = chars + i * CHUNK_CHARS;
    await beginChunk(page);
    frame(text.slice(from, from + CHUNK_CHARS - label.length) + label);
    await expect(bubble).toContainText(label, { timeout: 30_000 });
    const work = await endChunk(page);
    parsedChars.push(work.parsedChars);
    fibers.push(work.fibers);
  }
  // Close the turn. A chat left streaming republishes its token rate every 250ms
  // for as long as it lives, and two of them out of phase never leave the probe
  // its quiet window while the next size is measured.
  ws.send({ type: "stream:end", sessionKey, topicId: topic.id, messageId });
  await expect(page.locator('[data-testid="stream-token-rate"][data-streaming="true"]')).toHaveCount(0, { timeout: 30_000 });
  return {
    messageChars: chars,
    parsedChars,
    fibers,
    parsedCharsMedian: median(parsedChars),
    fibersMedian: median(fibers),
  };
}
