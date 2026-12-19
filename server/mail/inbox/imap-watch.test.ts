/**
 * @covers MAIL-01
 * The IMAP watch on a recorded session: an EXISTS rings the doorbell, a dropped connection is reopened with a
 * growing wait, a server without IDLE is asked with NOOP.
 */
import { describe, expect, test } from "bun:test";
import { runImapWatch, type ImapWatchConnection } from "./imap-watch";

function fakeConnection(supportsIdle = true) {
  let exists: () => void = () => undefined;
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const log: string[] = [];
  const connection: ImapWatchConnection = {
    supportsIdle,
    async open() { log.push("open"); },
    onExists(callback) { exists = callback; },
    closed: () => ended,
    async noop() { log.push("noop"); },
    async close() { log.push("close"); end(); },
  };
  return { connection, log, ring: () => exists(), drop: () => end() };
}

describe("runImapWatch", () => {
  test("every EXISTS is one doorbell, and a dropped connection is reopened with a doubling wait", async () => {
    const abort = new AbortController();
    const sessions = [fakeConnection(), fakeConnection(), fakeConnection()];
    const waits: number[] = [];
    let bells = 0;
    let next = 0;
    const done = runImapWatch({
      signal: abort.signal, baseBackoffMs: 10, maxBackoffMs: 25, stableMs: 1_000_000,
      connect: async () => {
        const session = sessions[next++]!;
        queueMicrotask(() => setTimeout(() => { session.ring(); session.ring(); session.drop(); }, 0));
        return session.connection;
      },
      changed: () => { bells++; },
      sleep: async (ms) => { waits.push(ms); if (next >= 3) abort.abort(); },
    });
    await done;
    expect(bells).toBe(6);
    expect(waits).toEqual([20, 25, 25]);
    expect(sessions.every((s) => s.log[0] === "open" && s.log.includes("close"))).toBe(true);
  });

  test("a connect error is reported and retried", async () => {
    const abort = new AbortController();
    const errors: unknown[] = [];
    await runImapWatch({
      signal: abort.signal, baseBackoffMs: 1, connect: async () => { throw new Error("refused"); }, changed: () => undefined,
      onError: (e) => errors.push(e), sleep: async () => { if (errors.length >= 2) abort.abort(); },
    });
    expect(errors).toHaveLength(2);
  });

  test("without IDLE the connection is asked with NOOP", async () => {
    const abort = new AbortController();
    const session = fakeConnection(false);
    let sleeps = 0;
    await runImapWatch({
      signal: abort.signal, pollMs: 5, connect: async () => session.connection, changed: () => undefined,
      sleep: async () => { if (++sleeps >= 3) abort.abort(); },
    });
    expect(session.log.filter((l) => l === "noop").length).toBeGreaterThanOrEqual(2);
  });
});
