/**
 * @covers MAIL-01
 * The `watch` op: a bell brings a mailbox's round forward, coalesced, and a dead watcher is started again.
 * A fake adapter that emits `changed`, a fake clock, a real SQLite file with the real migrations.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readBells, type WatchSource } from "../../../scripts/mail-adapters/lib/contract";
import { createInbox, type InboxOptions } from "./inbox";
import { clock, createTestDb, mailbox, message, scriptedAdapter, type TestDb } from "./inbox-test-support";
import { readState } from "./store";

let testDb: TestDb;
let db: Database;
let time: ReturnType<typeof clock>;
beforeEach(() => { testDb = createTestDb(); db = testDb.open(); time = clock(); });
afterEach(() => testDb.dispose());

const watching = mailbox({ adapter: { argv: ["/bin/adapter"], env: {}, canWatch: true } });
const instantSleep = async () => { await Promise.resolve(); };
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

/** A watcher whose bells the test rings by hand; `end()` makes the process die. */
function fakeWatch() {
  const state = { starts: 0, ring: () => {}, end: () => {} };
  const source: WatchSource = (onBell, signal) => new Promise<void>((resolve) => {
    state.starts += 1;
    state.ring = onBell;
    state.end = resolve;
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  return { state, source };
}

function build(adapter: ReturnType<typeof scriptedAdapter>["adapter"], extra: Partial<InboxOptions> = {}) {
  return createInbox({ db, now: time.now, mailboxes: () => [watching], adapterFor: () => adapter, alert: () => {}, owner: "server-a", sleep: instantSleep, ...extra });
}

describe("bells", () => {
  test("a bell reads the mailbox before the 60 s round is due, and is written as the last bell", async () => {
    const script = scriptedAdapter([message("a", "2026-11-28T09:00:00.000Z")]);
    const watch = fakeWatch();
    const inbox = build(script.adapter, { watchFor: () => watch.source });
    await inbox.tick(); // the first round reads and starts the watcher
    expect(watch.state.starts).toBe(1);
    expect(readState(db, "box").lastBellAt).toBeNull();
    script.state.gate = null;
    time.advance(5_000); // far from due: the plain round would say not_due
    watch.state.ring();
    await settle();
    expect(script.requests).toHaveLength(2);
    expect(readState(db, "box").lastBellAt).toBe(time.now().toISOString());
    inbox.stop();
  });

  test("a burst of bells while a round is in flight makes one more round, not many", async () => {
    const script = scriptedAdapter([message("a", "2026-11-28T09:00:00.000Z")]);
    const watch = fakeWatch();
    const inbox = build(script.adapter, { watchFor: () => watch.source });
    await inbox.tick();
    const before = script.requests.length;
    let open!: () => void;
    script.state.gate = new Promise<void>((resolve) => { open = resolve; });
    for (let i = 0; i < 5; i++) watch.state.ring();
    await settle();
    expect(script.requests.length - before).toBe(1); // one in flight
    open();
    await settle();
    expect(script.requests.length - before).toBe(2); // plus one queued, whatever the number of bells
    inbox.stop();
  });

  test("a watcher that dies is started again", async () => {
    const script = scriptedAdapter([]);
    const watch = fakeWatch();
    const inbox = build(script.adapter, { watchFor: () => watch.source });
    await inbox.tick();
    expect(watch.state.starts).toBe(1);
    watch.state.end();
    await settle();
    expect(watch.state.starts).toBe(2);
    inbox.stop();
  });

  test("a mailbox whose adapter cannot watch gets no watcher", async () => {
    const script = scriptedAdapter([]);
    const watch = fakeWatch();
    const inbox = build(script.adapter, { watchFor: () => watch.source, mailboxes: () => [mailbox()] });
    await inbox.tick();
    expect(watch.state.starts).toBe(0);
  });
});

describe("reading the bells of a process", () => {
  test("one bell per `changed` line, whatever the chunking, and noise is ignored", async () => {
    let bells = 0;
    async function* chunks() { yield '{"changed":tr'; yield 'ue}\nnot json\n{"changed":false}\n'; yield '{"changed":true}'; }
    await readBells(chunks(), () => { bells += 1; });
    expect(bells).toBe(2);
  });
});
