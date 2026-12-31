/** @covers HOLD-44, HOLD-40 */
import { describe, expect, test } from "bun:test";
import { parseDeliverySettings } from "../../server/schedule/deliver/settings";
import { dueNow } from "./schedule";
import type { DigestState } from "./state";

const items = [{ key: "task:a", signature: "s1" }];
const sentAt = (iso: string, map = [{ key: "task:a", signature: "s1" }]): DigestState => ({
  at: iso, day: iso.slice(0, 10), text: "", map: map.map((m, i) => ({ ...m, n: `1.${i + 1}`, group: "g", title: "t", kind: "decision", source: "card", options: [], recommended: null, taskId: null, projectId: null, askId: null })),
});
const at = (hhmm: string) => new Date(`2026-12-09T${hhmm}:00Z`);

describe("when the digest is due", () => {
  test("before the first hour nothing, after it the first of the day goes", () => {
    expect(dueNow(at("08:59"), "UTC", [9, 14, 19], null, null, items)).toBeNull();
    expect(dueNow(at("09:05"), "UTC", [9, 14, 19], null, null, items)).toEqual({ slot: "2026-12-09@09" });
  });

  test("a digest from yesterday does not count, an empty list never goes", () => {
    expect(dueNow(at("09:05"), "UTC", [9], null, sentAt("2026-12-08T19:00:00Z"), items)).toEqual({ slot: "2026-12-09@09" });
    expect(dueNow(at("09:05"), "UTC", [9], null, null, [])).toBeNull();
  });

  test("once sent for the slot, nothing more until the next hour", () => {
    expect(dueNow(at("09:30"), "UTC", [9, 14], null, sentAt("2026-12-09T09:05:00Z", [{ key: "task:z", signature: "x" }]), items)).toBeNull();
  });

  test("at the next hour only something new makes it go", () => {
    const morning = sentAt("2026-12-09T09:05:00Z");
    expect(dueNow(at("14:05"), "UTC", [9, 14], null, morning, items)).toBeNull();
    expect(dueNow(at("14:05"), "UTC", [9, 14], null, morning, [{ key: "task:a", signature: "s2" }])).toEqual({ slot: "2026-12-09@14" });
    expect(dueNow(at("14:05"), "UTC", [9, 14], null, morning, [...items, { key: "task:b", signature: "s" }])).toEqual({ slot: "2026-12-09@14" });
  });

  test("never in quiet hours", () => {
    expect(dueNow(at("22:30"), "UTC", [22], { from: "22:00", to: "08:00", tz: "UTC" }, null, items)).toBeNull();
  });

  test("the digest setting: absent or without valid hours is off, limits have defaults", () => {
    expect(parseDeliverySettings("{}").digest).toBeNull();
    expect(parseDeliverySettings(JSON.stringify({ digest: { hours: [25, "9"] } })).digest).toBeNull();
    expect(parseDeliverySettings(JSON.stringify({ digest: { hours: [19, 9, 9] } })).digest).toEqual({ hours: [9, 19], maxDecisions: 5, maxLines: 28, tz: null });
    expect(parseDeliverySettings(JSON.stringify({ digest: { hours: [8], maxDecisions: 3, maxLines: 40, tz: "UTC" } })).digest).toEqual({ hours: [8], maxDecisions: 3, maxLines: 40, tz: "UTC" });
  });
});
