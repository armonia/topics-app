/**
 * @covers MAIL-01
 * The imapflow connection of the watch: folder opened read only, IDLE renewed every 25 minutes, EXISTS wired.
 */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createImapWatchConnector, IMAP_IDLE_RENEW_MS, type WatchClientFactory } from "./imap-watch-connection";

function fake(idle = true) {
  const calls: { options?: Record<string, unknown>; open?: [string, unknown] } = {};
  const emitter = new EventEmitter();
  const factory: WatchClientFactory = (options) => {
    calls.options = options as unknown as Record<string, unknown>;
    return Object.assign(emitter, {
      capabilities: new Map(idle ? [["IDLE", true]] : []),
      connect: async () => undefined,
      mailboxOpen: async (name: string, o: unknown) => { calls.open = [name, o]; return {}; },
      noop: async () => undefined, logout: async () => undefined, close: () => undefined,
    }) as never;
  };
  return { calls, emitter, factory };
}
const target = { host: "h", port: 993, user: "u", pass: "p", folder: "INBOX" };

test("opens the folder read only (EXAMINE) and renews IDLE every 25 minutes", async () => {
  const { calls, factory } = fake();
  const connection = await createImapWatchConnector(target, factory)();
  await connection.open();
  expect(calls.open).toEqual(["INBOX", { readOnly: true }]);
  expect(calls.options?.maxIdleTime).toBe(25 * 60_000);
  expect(IMAP_IDLE_RENEW_MS).toBe(25 * 60_000);
  expect(connection.supportsIdle).toBe(true);
});

test("an EXISTS event rings the callback, a close resolves closed()", async () => {
  const { emitter, factory } = fake(false);
  const connection = await createImapWatchConnector(target, factory)();
  let rings = 0;
  connection.onExists(() => { rings += 1; });
  emitter.emit("exists", { count: 5 });
  emitter.emit("close");
  await connection.closed();
  expect(rings).toBe(1);
  expect(connection.supportsIdle).toBe(false);
});
