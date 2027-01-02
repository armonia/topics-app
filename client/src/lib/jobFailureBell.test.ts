/**
 * The failure of a scheduled job (R24) is something broken, not something to answer:
 * the bell lists it under «Other» and the number the person sees leaves it out.
 * A system row is not listed at all.
 *
 * @covers SCHED-07, ATTN-08
 */
// The bell takes the person rule from the chunk it is loaded in: here it is simply in.
import './personWait';
import { describe, expect, test } from "bun:test";
import { chromeAttentionSubjects } from "../state/attentionTotal";
import { inboxModel } from "./inboxModel";
import { NO_HUB, bellLayout } from "./bellGroups";
import type { AttentionSnapshot } from "../../../shared/attention";

const snap = (subject: string, over: Partial<AttentionSnapshot> = {}): AttentionSnapshot => ({
  subject, state: "idle", reason: null, outcome: null, detail: null, since: "2026-11-26T10:00:00.000Z",
  epoch: 1, seenEpoch: 0, lit: false, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
});
const failed = (id: string) => snap(`job:${id}`, { state: "finished", outcome: "error", lit: true, detail: "Sync has failed 3 times in a row" });
const rowsOf = (...rows: AttentionSnapshot[]) => new Map(rows.map((r) => [r.subject, r]));

describe("a job failure on the number the person sees", () => {
  test("the lit job subject is one of the chrome subjects and one row of the bell, in sight and on the number (AUTO-05)", () => {
    const rows = rowsOf(failed("j1"));
    expect(chromeAttentionSubjects(rows, {}, []).map((s) => s.key)).toEqual(["job:j1"]);
    const layout = bellLayout({ model: inboxModel(rows, {}, [], []), hub: NO_HUB, cards: [], now: Date.now() });
    expect(layout.total).toBe(1);
    expect(layout.other).toEqual([]);
    expect(layout.failed).toHaveLength(1);
    expect(layout.failed[0]).toMatchObject({ source: "topics", item: { title: "Sync has failed 3 times in a row", url: null } });
  });

  test("a system row, or a job seen already, does not count", () => {
    const rows = rowsOf(snap("system:notice", { state: "finished", outcome: "error", lit: true }), { ...failed("j2"), lit: false, seenEpoch: 1 });
    expect(chromeAttentionSubjects(rows, {}, [])).toEqual([]);
    const layout = bellLayout({ model: inboxModel(rows, {}, [], []), hub: NO_HUB, cards: [], now: Date.now() });
    expect(layout.total).toBe(0);
    expect(layout.failed).toEqual([]);
    expect(layout.other).toEqual([]);
  });
});
