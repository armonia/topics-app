/** @covers HOLD-31 */
import { describe, expect, test } from "bun:test";
import { createNeedsYouRouter } from "./needs-you";
import { collectNeedsYou } from "../attention/needs-you";
import type { AttentionSnapshot } from "../../shared/attention";
import type { WaitingEntry } from "../attention/waiting-items";

const json = (body: unknown, status = 200) => Response.json(body, { status });
const entry = (over: Partial<WaitingEntry>): WaitingEntry => ({ id: "e1", tipo: "decisione", title: "Pick", why: "", link: null, from: "agent", at: 1000, ...over }); // allow-italian: wire value
const snap = (over: Partial<AttentionSnapshot>): AttentionSnapshot => ({ subject: "topic:t1", state: "needs-you", reason: "question", detail: "Which one?", since: new Date(5000).toISOString(), ...over }) as AttentionSnapshot;

async function read(sources: Parameters<typeof collectNeedsYou>[0]) {
  const router = createNeedsYouRouter({ json } as never, { list: () => collectNeedsYou(sources) });
  const res = await router(new Request("http://x/api/needs-you"), new URL("http://x/api/needs-you"), "/api/needs-you", "GET");
  return (await res!.json()) as Array<{ key: string; source: string; reason: string; class: string | null; due: number | null; link: string | null }>;
}

describe("GET /api/needs-you", () => {
  test("answers an array with key, reason, class, due and link", async () => {
    const rows = await read({
      cards: [{ id: "c1", text: "Card", waitOnPerson: { reason: "human_ask" }, humanAskClass: "money", since: new Date(2000).toISOString() }],
      entries: [entry({ due: 9000, link: "https://example.com" })],
      snapshots: [snap({})],
    });
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.map((r) => r.key)).toEqual(["entry:e1", "task:c1", "topic:t1"]);
    expect(rows[1]).toMatchObject({ source: "card", reason: "human_ask", class: "money" });
    expect(rows[0]).toMatchObject({ due: 9000, link: "https://example.com" });
  });

  test("an entry that names an open card is one row: the card wins", async () => {
    const rows = await read({
      cards: [{ id: "c1", text: "Card", waitOnPerson: { reason: "review" } }],
      entries: [entry({ taskId: "c1" })],
      snapshots: [],
    });
    expect(rows.map((r) => r.key)).toEqual(["task:c1"]);
  });

  test("no row has the automation reason, and a card nobody waits on is absent", async () => {
    const rows = await read({
      cards: [{ id: "c2", text: "Machine cause", waitOnPerson: null }, { id: "c3", text: "x", waitOnPerson: { reason: "automation" } }],
      entries: [],
      snapshots: [snap({ subject: "task:c9" }), snap({ state: "working" })],
    });
    expect(rows).toEqual([]);
  });

  test("another path is not its business", async () => {
    const router = createNeedsYouRouter({ json } as never, { list: () => [] });
    expect(await router(new Request("http://x/api/other"), new URL("http://x/api/other"), "/api/other", "GET")).toBeNull();
  });
});
