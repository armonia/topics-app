/**
 * An item of the waiting registry follows its card, and only a declared ttl expires it.
 *
 * @covers HOLD-31
 * @covers HOLD-32
 */
import { describe, expect, test } from "bun:test";
import { createWaitingStore, type CardLookup } from "./waiting-items";
import { collectNeedsYou } from "./needs-you";

const DAY = 86_400_000;
const cards: Record<string, CardLookup> = { "card-open-1": { status: "review", waits: true } };

describe("waiting item lifecycle", () => {
  test("an item that names an open card is born with its taskId", () => {
    const s = createWaitingStore({ cardOf: (id) => cards[id] ?? null });
    s.open({ tipo: "vista", title: "look", link: "#task=card-open-1" });
    expect(s.list()[0]!.taskId).toBe("card-open-1");
  });

  test("an item naming a card that does not wait for a person gets no taskId", () => {
    const s = createWaitingStore({ cardOf: () => ({ status: "in_progress", waits: false }) });
    s.open({ tipo: "vista", title: "look", link: "#task=card-open-1" });
    expect(s.list()[0]!.taskId).toBeUndefined();
  });

  test("the list shows one row: the card wins, the entry lends deadline and recommendation", () => {
    const s = createWaitingStore();
    s.open({ tipo: "decisione", title: "pick", taskId: "card-open-1", due: 9000, recommended: "A" });
    const rows = collectNeedsYou({
      cards: [{ id: "card-open-1", text: "the card", waitOnPerson: { reason: "review" } as never, since: null }],
      entries: s.list(), snapshots: [],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "card", due: 9000, recommended: "A" });
  });

  test("the item closes when its card leaves review or goes to done", () => {
    const s = createWaitingStore();
    s.open({ tipo: "vista", title: "a", taskId: "c1" });
    s.open({ tipo: "vista", title: "b", taskId: "c2" });
    s.open({ tipo: "vista", title: "c", taskId: "c3" });
    const closed = s.syncCards((id) => (id === "c1" ? { status: "done", waits: false } : id === "c2" ? { status: "in_progress", waits: false } : null));
    expect(closed).toBe(2);
    expect(s.list().map((i) => i.title)).toEqual(["c"]);
  });

  test("an item with no ttl is still open after 60 days", () => {
    let t = 0;
    const s = createWaitingStore({ now: () => t });
    s.open({ tipo: "decisione", title: "old" });
    t = 60 * DAY;
    expect(s.list()).toHaveLength(1);
  });

  test("an item with a ttl expires, and every reopen refreshes seenAt", () => {
    let t = 0;
    const s = createWaitingStore({ now: () => t });
    const input = { tipo: "decisione", title: "x", key: "k", ttl: 10 };
    s.open(input);
    t = 8;
    s.open(input);
    t = 15;
    expect(s.list()).toHaveLength(1);
    expect(s.list()[0]!.seenAt).toBe(8);
    t = 19;
    expect(s.list()).toHaveLength(0);
  });

  test("several access items become one row", () => {
    const s = createWaitingStore();
    s.open({ tipo: "vista", title: "Sign in to A", key: "login:a", from: "x" });
    s.open({ tipo: "vista", title: "Sign in to B", key: "access:b", from: "y" });
    expect(s.list()).toHaveLength(1);
  });
});
