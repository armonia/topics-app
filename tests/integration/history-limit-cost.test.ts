/**
 * What `{"limit":1}` COSTS on a fat session.
 *
 * `/api/history` used to hydrate the whole thread before applying the limit:
 * `SELECT *` on every row of the session, then a `JSON.parse` of `blocks` and
 * of `tool_calls` for each one, and only at the end a `slice(-limit)`. On the
 * heaviest topic of this machine (49 messages, 7.0 MB of blocks plus 7.2 MB of
 * tool calls) that meant reading and parsing 14.2 MB to answer 5 KB - with
 * bun:sqlite being synchronous and Bun having one event loop, streaming, WS,
 * PTY and the browser pane all stop for the duration.
 *
 * The gate is a RATIO, not a stopwatch: the same request against a session ten
 * times fatter must not cost ten times more, because the answer is the same
 * size. Both sides are measured in the same run, on the same machine, in the
 * same interleaved loop, so a loaded CI moves them together.
 *
 * The last test is the gate looking at itself: it asks for the WHOLE thread
 * (`limit:0`, what the chat pane sends) and demands the fat session be visibly
 * more expensive - if that one did not grow, the fixture would not be fat and
 * the ratio above would prove nothing.
 * @covers WIRE-09
 */
import { describe, expect, test, beforeAll } from "bun:test";
import { setupTestDataDir, createTestAppContext, testTmpDir } from "./helpers";
import type { AppContext, StoredMessage } from "../../server/types";
import type { ToolCall, ContentBlock } from "../../shared/types";

const TEST_DATA = testTmpDir("history-limit-cost-data");

beforeAll(() => setupTestDataDir(TEST_DATA));

/** Roughly half a megabyte of tool output, the shape a real agentic turn has. */
function blob(seed: string, kb: number): string {
  const line = `${seed} :: one line of a tool output, about as long as a real one\n`;
  return line.repeat(Math.ceil((kb * 1024) / line.length));
}

const TURN_KB = 500;

/** N assistant turns, each carrying ~TURN_KB in `blocks` AND in `tool_calls`. */
function seedThread(ctx: AppContext, sessionKey: string, prefix: string, turns: number): void {
  const msgs: StoredMessage[] = [];
  let parentId: string | null = null;
  for (let i = 0; i < turns; i++) {
    const u = `${prefix}-u${i}`;
    msgs.push({ id: u, role: "user", content: `question ${i}`, timestamp: new Date(Date.now() + i * 2000).toISOString(), parentId });
    // The fat sits in the command, not the output: a closed row's output is
    // kept out of `blocks` (server/lib/tool-output-store.ts) and a page never
    // reads it, so a fat output would no longer make the session fat for this
    // route. A long command stays in the row and is cut to its head on the wire.
    const command = blob(`${prefix}-${i}`, TURN_KB);
    const tc: ToolCall = { id: `${prefix}-t${i}`, name: "Bash", args: {}, status: "success", detail: { type: "shell", command, output: `done ${i}` } };
    const blocks: ContentBlock[] = [
      { kind: "tool", toolCall: tc } as ContentBlock,
      { kind: "text", text: `answer ${i}` } as ContentBlock,
    ];
    const a = `${prefix}-a${i}`;
    msgs.push({ id: a, role: "assistant", content: `answer ${i}`, timestamp: new Date(Date.now() + i * 2000 + 1000).toISOString(), parentId: u, blocks, toolCalls: [tc] });
    parentId = a;
  }
  ctx.saveLocalMessages(sessionKey, msgs);
}

type Caller = ((limit: number) => Promise<{ status: number; messages: StoredMessage[]; total: number; bytes: number }>) & {
  /** Rows whose bodies (`blocks`, `tool_calls`) were decoded so far. */
  hydratedRows: () => number;
};

async function historyCaller(sessionKey: string, turns: number): Promise<Caller> {
  const { createHistoryRouter } = await import("../../server/routes/history");
  const ctx = await createTestAppContext();
  seedThread(ctx, sessionKey, sessionKey.replace(/[^a-z0-9]/gi, ""), turns);
  // Count the rows the route decodes: the router takes both hydration entry
  // points (and the full loader) from `ctx` when it is built, so wrapping them here sees every call.
  let hydrated = 0;
  const realBulk = ctx.hydrateMessageBodies;
  ctx.hydrateMessageBodies = (msgs, opts) => { hydrated += msgs.length; return realBulk(msgs, opts); };
  const realLoad = ctx.loadLocalMessages;
  ctx.loadLocalMessages = ((...args: Parameters<typeof realLoad>) => {
    const rows = realLoad(...args);
    hydrated += rows.length;
    return rows;
  }) as typeof realLoad;
  const realOne = ctx.messageBodyHydrator;
  ctx.messageBodyHydrator = (msgs, opts) => {
    const decode = realOne(msgs, opts);
    return (m) => { hydrated += 1; return decode(m); };
  };
  const router = createHistoryRouter(ctx, {
    matchHistoryRoute: (p) => (p.startsWith("/api/history/") ? decodeURIComponent(p.slice("/api/history/".length)) : null),
    providerForSessionKey: () => { throw new Error("no provider: the fixture already has the local messages"); },
  });
  const path = `/api/history/${encodeURIComponent(sessionKey)}`;
  const call = async (limit: number) => {
    const url = new URL(`http://h${path}?limit=${limit}`);
    const resp = (await router(new Request(url), url, path, "GET"))!;
    const body = await resp.text();
    const parsed = JSON.parse(body);
    return { status: resp.status, messages: parsed.messages, total: parsed.total, bytes: body.length };
  };
  return Object.assign(call, { hydratedRows: () => hydrated });
}

/** Median wall clock of `runs` calls, interleaving the two sessions. */
async function medianPair(a: Caller, b: Caller, limit: number, runs = 5): Promise<[number, number]> {
  const ta: number[] = [];
  const tb: number[] = [];
  for (let i = 0; i < runs; i++) {
    let t0 = performance.now(); await a(limit); ta.push(performance.now() - t0);
    t0 = performance.now(); await b(limit); tb.push(performance.now() - t0);
  }
  const median = (xs: number[]) => xs.sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  return [median(ta), median(tb)];
}

describe("cost of a limited /api/history", () => {
  test("a one-message answer does not pay for the whole session", async () => {
    // ~1 MB against ~14 MB across `blocks` + `tool_calls`.
    const small = await historyCaller("topic:cost-small", 1);
    const big = await historyCaller("topic:cost-big", 14);

    const first = await big(1);
    expect(first.status).toBe(200);
    expect(first.messages.length).toBe(1);
    expect(first.total).toBe(28);

    const [tSmall, tBig] = await medianPair(small, big, 1);
    // Before the fix this ratio was ~14x: the limit was applied after
    // hydrating everything. The bar is deliberately loose (a shared machine
    // moves both numbers) - what it rejects is growth PROPORTIONAL to the
    // session, not the millisecond. 8 sits under the ~14x of the bug and above the ~5x seen on a runner at load 20.
    const ratio = tBig / Math.max(tSmall, 0.05);
    expect(ratio).toBeLessThan(8);
  });

  test("the fixture really is fat: asking for everything does cost more", async () => {
    const small = await historyCaller("topic:cost-small-all", 1);
    const big = await historyCaller("topic:cost-big-all", 14);
    // This case keeps the one above from being vacuous: a ratio under 4x
    // proves nothing if the fat session is not actually fat. It used to time
    // two full reads and demand >3x, and under load the ratio collapsed: the
    // small read inflates in relative terms, and a median of three samples
    // does not absorb it. The fatness is DATA, so measure the data: the
    // payload the server has to build, which no scheduler can shrink.
    const tiny = (await small(0)).bytes;
    const fat = (await big(0)).bytes;
    expect(fat / tiny).toBeGreaterThan(3);

    // And those bytes have to cost WORK, counted rather than timed: a stopwatch
    // ratio collapses under load (2.28 against a bar of 3 on a busy CI runner),
    // while the number of rows the route decodes is the same on any machine.
    // A full read decodes every row; a limited one only what it returns. If
    // the limit were applied after hydration (the original bug) the second
    // count would equal the first and this fails.
    const before = big.hydratedRows();
    await big(0);
    const rowsAll = big.hydratedRows() - before;
    const mid = big.hydratedRows();
    await big(1);
    const rowsOne = big.hydratedRows() - mid;
    expect(rowsAll).toBeGreaterThanOrEqual(28);
    expect(rowsOne * 10).toBeLessThanOrEqual(rowsAll);
  });

  test("the limited answer carries the same message the full one ends with", async () => {
    const big = await historyCaller("topic:cost-identity", 4);
    const one = (await big(1)).messages[0];
    const all = (await big(0)).messages;
    expect(one.id).toBe(all[all.length - 1].id);
    // And it is hydrated: the returned row keeps its timeline, tool block
    // included (`toolCalls` is the copy `leanMessagesForWire` drops when the
    // blocks already carry it - see history-payload-weight.test.ts).
    const blocks = one.blocks ?? [];
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.some((b) => (b as { kind?: string }).kind === "tool")).toBe(true);
  });
});
