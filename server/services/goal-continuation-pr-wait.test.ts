/**
 * A chat that waits on a pull request (`wait_for_pr`) is not idle: the wait's
 * outcome wakes it. On 23/12 such a chat got «Objective still open» 4 times in
 * two hours with nothing to do, re-reading 320-340k tokens each time.
 *
 * The loop reads rows another module writes, so none is written here by hand:
 * the wait is opened and closed by `createPrWaits`, the wake travels `chatWake`
 * into the real chat route, and the database has every migration
 * (`createTestAppContext`). Only GitHub, the clock, the model and the judge are
 * fake.
 *
 * @covers CHAT-GOALLOOP-01
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createGoalContinuation, type ChatGoalLoop, type TurnEndInfo } from "./goal-continuation";
import { setGoal } from "./goals";
import { chatWake } from "../mail/waits/chat-wake";
import { createPrWaits, type PrSnapshot } from "../pr-waits/service";
import { createChatRouter } from "../routes/chat";
import type { AIProvider, StreamHandler } from "../providers/types";
import type { AppContext, Topic } from "../types";

const ROOT = testTmpDir("goal-continuation-pr-wait");
const HOUR = 3_600_000;
const OPEN_PR: PrSnapshot = {
  state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: "PENDING",
};

let ctx: AppContext;
let chat: ReturnType<typeof createChatRouter>;
const handlers: StreamHandler[] = [];

let clock: number;
let pr: PrSnapshot;
let judged: number;
let nudges: string[];
let timers: Array<() => void>;
/** What the loop answered to the turns the chat route ran. */
let routeTurns: Array<Promise<string>>;
let onTurnEnd: ReturnType<typeof createGoalContinuation>;
let sessionKey: string;
let turn: TurnEndInfo;
let chats = 0;

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  const provider = {
    name: "topics",
    capabilities: new Set(["streaming"]),
    contextStrategy: "history-aware",
    get connected() { return true; },
    registerStreamHandler: (_sk: string, _rid: string | undefined, h: StreamHandler) => { handlers.push(h); },
    unregisterStreamHandler: () => {},
    sendChat: () => new Promise<{ runId?: string }>(() => {}),
    defaultModel: () => "fake-model",
    abort: async () => {},
    start: () => {}, stop: () => {},
    complete: async () => ({ content: "" }),
  } as unknown as AIProvider;
  // The route gets the loop of the current test, so the wake's own turn ends in it.
  const goalLoop = {
    useRoute: () => {},
    onTurnEnd: (info: TurnEndInfo) => { const outcome = onTurnEnd(info); routeTurns.push(outcome); return outcome; },
    resend: async () => {},
    stopWaiting: () => {},
    resumeAfterBoot: async () => {},
  } as unknown as ChatGoalLoop;
  chat = createChatRouter(ctx, {
    resolveProvider: () => provider, goalLoop,
    detectLocalhostAutoNav: () => {}, bindTopicToProject: () => {}, resolveProjectRef: () => null,
    getProjectIdForTopic: () => null, getWorkspaceProjects: () => [], autoBindProject: () => {},
    watchSessionForSubagents: () => {}, updateUnreadCount: () => {},
    browserNavigatedTopics: new Set<string>(), WORKSPACE_DIR: `${ROOT}/ws`,
  } as never);
});
afterAll(() => cleanupTestDataDir(ROOT));

beforeEach(() => {
  ctx.db.run("DELETE FROM pr_waits"); // a sweep looks at every wait in the table
  const id = `pr-wait-${++chats}`;
  sessionKey = `topic:${id}`;
  const at = new Date().toISOString();
  ctx.saveSingleTopic({
    id, name: id, slug: id, parentId: null, links: [], sessionKey, color: "#5865f2", icon: "MessageSquare",
    createdAt: at, updatedAt: at, archived: false, provider: "topics",
  } as Topic);
  setGoal(ctx.db, { topicId: id, content: "land the PR" });
  turn = {
    sessionKey, topicId: id, dispatched: false, end: "end_turn",
    discarded: false, pendingAsk: false, usedTools: true, lastAssistantText: "waiting for the PR",
  };
  clock = Date.now();
  pr = OPEN_PR;
  judged = 0;
  nudges = [];
  timers = [];
  routeTurns = [];
  onTurnEnd = createGoalContinuation({
    db: ctx.db,
    now: () => clock,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    judge: async () => { judged++; return "continue"; },
    resend: async ({ text }) => { nudges.push(text); },
    announce: () => {},
    broadcast: () => {},
  });
});

/** The waits service, waking through `chatWake` and the chat route. `hold` delays the mark `delivered`. */
function prWaits({ chatBusy = false, hold }: { chatBusy?: boolean; hold?: Promise<void> } = {}) {
  const wake = chatWake({
    db: ctx.db, route: chat, chatOpen: () => true, pollMs: 10,
    isBusy: (sk) => chatBusy || ctx.activeStreams.has(sk),
  });
  return createPrWaits({
    db: ctx.db, now: () => new Date(clock), chatOpen: () => true,
    read: async () => ({ ok: true, value: pr }),
    wakeChat: async (target) => { const verdict = await wake(target); await hold; return verdict; },
  });
}

/** `wait_for_pr` as the chat calls it, one hour of deadline. */
const waitForPr = (waits: ReturnType<typeof prWaits>, chatKey = sessionKey) =>
  waits.create({ sessionKey: chatKey, repo: "o/r", prNumber: 7, until: "merged", expiresAt: new Date(clock + HOUR).toISOString() });

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

/** The model answers the turn the wake opened, and the route closes it. */
async function answerWake(): Promise<string> {
  await until(() => handlers.length === 1);
  const h = handlers.pop()!;
  h.onTextDelta("The PR is merged.", "The PR is merged.");
  h.onDone({ result: "The PR is merged.", turnEnd: { end: "end_turn" } });
  await until(() => routeTurns.length === 1);
  return routeTurns[0]!;
}

describe("goal loop vs an open pull request wait", () => {
  test("open wait: no judge, no nudge; once the outcome is delivered the push is back", async () => {
    const waits = prWaits();
    const wait = waitForPr(waits);
    expect(await onTurnEnd(turn)).toBe("background");
    expect(judged).toBe(0);
    expect(nudges).toHaveLength(0);

    pr = { ...OPEN_PR, state: "MERGED", mergeCommit: "abcdef0123456789" };
    const sweep = waits.sweep();
    await answerWake();
    await sweep;
    expect(waits.get(wait.id)).toMatchObject({ state: "matched", wakeState: "delivered" });
    const nudged = nudges.length;
    expect(await onTurnEnd(turn)).toBe("continued");
    expect(nudges).toHaveLength(nudged + 1);
  });

  test("outcome not delivered yet: the goal waits for the wake", async () => {
    const waits = prWaits({ chatBusy: true });
    const wait = waitForPr(waits);
    pr = { ...OPEN_PR, state: "MERGED" };
    await waits.sweep();
    expect(waits.get(wait.id)).toMatchObject({ state: "matched", wakeState: "pending" });
    expect(await onTurnEnd(turn)).toBe("background");
    expect(nudges).toHaveLength(0);
  });

  test("the turn answering the outcome is judged, though the row is still marked pending", async () => {
    let release = () => {};
    const waits = prWaits({ hold: new Promise<void>((r) => { release = r; }) });
    const wait = waitForPr(waits);
    pr = { ...OPEN_PR, state: "MERGED" };
    const sweep = waits.sweep();
    expect(await answerWake()).toBe("continued");
    expect(waits.get(wait.id)?.wakeState).toBe("pending");
    expect(judged).toBe(1);
    release();
    await sweep;
  });

  test("an expired wait holds nothing", async () => {
    waitForPr(prWaits());
    clock += HOUR + 60_000;
    expect(await onTurnEnd(turn)).toBe("continued");
  });

  test("another chat's wait holds nothing", async () => {
    waitForPr(prWaits(), "topic:other");
    expect(await onTurnEnd(turn)).toBe("continued");
  });

  test("the check-in of a wait still open says the work is still running", async () => {
    waitForPr(prWaits());
    await onTurnEnd(turn);
    expect(timers).toHaveLength(1);
    clock += HOUR / 2;
    timers[0]!();
    await until(() => nudges.length === 1);
    expect(nudges[0]).toContain("still running");
  });
});
