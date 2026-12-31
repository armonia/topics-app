/**
 * A chat withdraws its own wait for a pull request: from the tool, through the
 * route, to the close verdict and the wake that must not leave.
 *
 * @covers PRWAIT-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DEFAULT_CLOSE_PHRASES } from "../../shared/close-phrase";
import { createCloseStates, type CloseStates } from "../close-state/service";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { callCancelPrWait, callWaitForPr } from "../mcp/board-tools";
import { callDeclareCloseState } from "../mcp/close-state-tools";
import { createPrWaits, type PrSnapshot } from "../pr-waits/service";
import { createCloseStateRouter } from "./close-state";
import { createTasksRouter } from "./tasks";
import { makeCtx, rawCall } from "./tasks-test-support";

const OPEN_PR: PrSnapshot = { state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: "PENDING" };
const running: CloseStates[] = [];
afterEach(() => { for (const s of running.splice(0)) s.stop(); });

function setup() {
  const db = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) if (m.sql.replace(/--.*$/gm, "").trim()) db.run(m.sql);
  const now = new Date().toISOString();
  for (const id of ["a", "b"]) db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [id, id, id, `sk-${id}`, now, now]);
  const states = createCloseStates({
    db, now: () => new Date(), phrases: () => DEFAULT_CLOSE_PHRASES, working: () => false, closingHook: () => () => "none",
    broadcast: () => {}, cardChanged: () => {}, coalesceMs: 0,
  });
  running.push(states);
  // A chat with no message has no close verdict at all.
  db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, end_reason) VALUES ('m0', 'sk-a', 'assistant', 'Working on it.', ?, 0, 'done')", [now]);
  let seen = OPEN_PR;
  let busy = false;
  const wakes: string[] = [];
  const waits = createPrWaits({
    db, chatOpen: () => true, read: async () => ({ ok: true, value: seen }), onChanged: () => states.schedule(),
    wakeChat: async (t) => { if (busy) return "retry"; wakes.push(t.id); return "done"; },
  });
  const ctx = makeCtx(db, [], { "sk-a": { projectPath: "/allowed/p", name: "a" }, "sk-b": { projectPath: "/allowed/p", name: "b" } });
  const tasks = createTasksRouter(ctx, undefined, { prWaits: () => waits } as never);
  const closing = createCloseStateRouter(ctx, states);
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const router = url.includes("/close-state") ? closing : tasks;
    return (await rawCall(router, init?.method ?? "GET", new URL(url).pathname, init?.body ? JSON.parse(String(init.body)) : undefined))
      ?? new Response("{}", { status: 404 });
  }) as typeof fetch;
  const args = (sessionKey: string) => ({ sessionKey, port: 1, baseUrl: "http://x" }) as never;
  const wait = async () => {
    const said = await callWaitForPr(args("sk-a"), { repo: "o/r", number: 7, until: "merged", expires_in_minutes: 60 }, fetchImpl);
    return said.match(/wait ([0-9a-f-]{36})/)![1]!;
  };
  return {
    db, waits, wakes, wait,
    merge: () => { seen = { ...OPEN_PR, state: "MERGED" }; },
    busy: (v: boolean) => { busy = v; },
    cancel: (sessionKey: string, id: string) => callCancelPrWait(args(sessionKey), { wait_id: id }, fetchImpl),
    closable: () => callDeclareCloseState(args("sk-a"), { state: "closable", reason: "done" }, fetchImpl),
  };
}

describe("cancel_pr_wait", () => {
  test("an open wait is withdrawn: nothing reaches the chat and the close verdict drops it", async () => {
    const s = setup();
    const id = await s.wait();
    const before = await s.closable();
    expect(before).toContain("pr o/r#7");
    expect(before).toContain("cancel_pr_wait");
    expect(await s.cancel("sk-a", id)).toContain("no wake will follow");
    expect(await s.closable()).toBe("Declared: the chat can be closed.");
    s.merge();
    await s.waits.sweep();
    expect(s.wakes).toEqual([]);
  });

  test("a fired wait whose message has not reached the chat is dropped", async () => {
    const s = setup();
    const id = await s.wait();
    s.busy(true);
    s.merge();
    await s.waits.sweep();
    expect(s.waits.get(id)?.wakeState).toBe("pending");
    expect(await s.cancel("sk-a", id)).toContain("no wake will follow");
    expect(s.waits.get(id)?.wakeState).toBe("dropped");
    s.busy(false);
    await s.waits.sweep();
    expect(s.wakes).toEqual([]);
    expect(await s.closable()).toBe("Declared: the chat can be closed.");
  });

  test("a wait whose message is already in the chat is not withdrawn", async () => {
    const s = setup();
    const id = await s.wait();
    s.busy(true);
    s.merge();
    await s.waits.sweep();
    s.db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, client_message_id) VALUES ('m1', 'sk-a', 'user', 'x', ?, 1, ?)", [new Date().toISOString(), `mail-wait:${id}`]);
    expect(await s.cancel("sk-a", id)).toContain("not open any more");
    expect(s.waits.get(id)?.wakeState).toBe("pending");
  });

  test("another chat cannot withdraw it", async () => {
    const s = setup();
    const id = await s.wait();
    await expect(s.cancel("sk-b", id)).rejects.toThrow("wait not found");
    expect(s.waits.get(id)?.state).toBe("open");
  });
});
