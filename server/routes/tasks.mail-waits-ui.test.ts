/**
 * The routes the screens use for the waits for a mail (mail-for-agents change, rule P6): the list with the health of
 * each mailbox, the withdrawal, and the frame that tells the other screens to read again.
 * @covers MAILWAIT-UI-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, rawCall } from "./tasks-test-support";
import { createMailWaits, type WaitOwners } from "../mail/waits/service";
import { recordFailure } from "../mail/inbox/store";
import { clock, createTestDb, mailbox, type TestDb } from "../mail/inbox/inbox-test-support";

const T0 = "2026-11-28T10:00:00.000Z";
const HOUR = 3_600_000;
const opened: TestDb[] = [];
afterEach(() => { for (const t of opened.splice(0)) t.dispose(); });

function setup(boxes = [mailbox()]) {
  const t = createTestDb(); opened.push(t);
  const mailDb = t.open();
  const time = clock(T0);
  const released: string[] = [];
  const owners: WaitOwners = { isOpen: () => true, wakeCard: (w) => { released.push(w.id); return "done"; }, wakeChat: async () => "done" };
  let n = 0;
  const waits = createMailWaits({ db: mailDb, mailboxes: () => boxes, owners, now: time.now, newId: () => `w${++n}` });
  const broadcasts: unknown[] = [];
  const router = createTasksRouter(makeCtx(freshDb(), broadcasts), undefined, { mailWaits: () => waits } as never);
  const make = (patch: Record<string, unknown> = {}) => waits.create({ ownerKind: "card", ownerId: "card-1", mailbox: "box", from: "sender@example.test", expiresAt: new Date(Date.parse(T0) + 2 * HOUR).toISOString(), ...patch } as never);
  return { waits, router, broadcasts, mailDb, time, released, make };
}
const list = async (router: ReturnType<typeof setup>["router"], query = "") => (await (await rawCall(router, "GET", `/api/mail-waits${query}`))!.json()).waits as Array<Record<string, unknown>>;

describe("GET /api/mail-waits", () => {
  test("an open wait shows who, which mailbox, since when and until when", async () => {
    const s = setup(); s.make();
    const [wait] = await list(s.router);
    expect(wait).toMatchObject({ id: "w1", ownerKind: "card", ownerId: "card-1", mailbox: "box", from: "sender@example.test", status: "open", health: "ok", error: null });
    expect(typeof wait!.since).toBe("string");
    expect(wait!.expiresAt).toBe(new Date(Date.parse(T0) + 2 * HOUR).toISOString());
  });

  test("the owner filter keeps one card or chat; half a filter is refused", async () => {
    const s = setup(); s.make(); s.make({ ownerKind: "chat", ownerId: "topic:chat1" });
    expect((await list(s.router)).length).toBe(2);
    expect((await list(s.router, "?owner_kind=chat&owner_id=topic%3Achat1")).map((w) => w.id)).toEqual(["w2"]);
    expect((await rawCall(s.router, "GET", "/api/mail-waits?owner_kind=chat"))!.status).toBe(400);
  });

  test("the mailbox no longer declared reads «noMailbox»; a failed last read reads «lastReadFailed» with a short error", async () => {
    const boxes = [mailbox()];
    const s = setup(boxes); s.make();
    recordFailure(s.mailDb, "box", `adapter exited 1\n${"x".repeat(500)}`, s.time.now());
    const [failed] = await list(s.router);
    expect(failed!.health).toBe("lastReadFailed");
    expect(String(failed!.error).length).toBeLessThanOrEqual(140);
    expect(failed!.failures).toBe(1);
    boxes.length = 0;
    expect((await list(s.router))[0]!.health).toBe("noMailbox");
  });

  test("a lapsed wait stays in the list as «expired» for a few days, then goes", async () => {
    const s = setup(); s.make();
    s.time.advance(3 * HOUR);
    await s.waits.sweep();
    const [lapsed] = await list(s.router);
    expect(lapsed).toMatchObject({ status: "expired", health: "expired" });
    s.time.advance(4 * 24 * HOUR);
    expect(await list(s.router)).toEqual([]);
  });

  test("with the waits not running the list is empty, not an error", async () => {
    const router = createTasksRouter(makeCtx(freshDb(), []), undefined, { mailWaits: () => null } as never);
    expect(await list(router)).toEqual([]);
  });
});

describe("DELETE /api/mail-waits/:id", () => {
  test("withdraws the wait, releases the parked card and tells the screens", async () => {
    const s = setup(); s.make();
    const resp = (await rawCall(s.router, "DELETE", "/api/mail-waits/w1"))!;
    expect(await resp.json()).toEqual({ waitId: "w1", cancelled: true });
    expect(s.released).toEqual(["w1"]);
    expect(s.broadcasts).toContainEqual({ type: "mail-wait:changed", waitId: "w1" });
    expect(await list(s.router)).toEqual([]);
  });

  test("a second withdrawal says nothing was cancelled and sends no frame; an unknown id is a 404", async () => {
    const s = setup(); s.make();
    await rawCall(s.router, "DELETE", "/api/mail-waits/w1");
    s.broadcasts.length = 0;
    expect(await (await rawCall(s.router, "DELETE", "/api/mail-waits/w1"))!.json()).toEqual({ waitId: "w1", cancelled: false });
    expect(s.broadcasts).toEqual([]);
    expect((await rawCall(s.router, "DELETE", "/api/mail-waits/nope"))!.status).toBe(404);
  });
});
