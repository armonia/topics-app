/**
 * Heavy job placement: free node, queue with reason, refusal above the ceiling.
 * @covers MACHINE-19
 */
import { describe, expect, test } from "bun:test";
import type { OverflowMachine } from "../services/dispatch-overflow";
import { placeHeavyJob } from "./heavy-placement";

const node = (id: string, over: Partial<OverflowMachine> = {}): OverflowMachine => ({ id, name: `n-${id}`, kind: "node", online: true, ...over });
const calm = { usedMb: 1000, ceilingMb: 8000 };

describe("placeHeavyJob", () => {
  test("a free node takes the job", () => {
    expect(placeHeavyJob({ kind: "suite", primary: calm, machines: [node("a")] })).toEqual({ where: "node", machineId: "a", machineName: "n-a" });
  });
  test("a full node is skipped for the next one", () => {
    const r = placeHeavyJob({ kind: "browser", primary: calm, machines: [node("a"), node("b")], busy: { a: 2 } });
    expect(r).toMatchObject({ where: "node", machineId: "b" });
  });
  test("no node: the job waits with the reason", () => {
    const r = placeHeavyJob({ kind: "build", primary: calm, machines: [node("a", { online: false })] });
    expect(r.where).toBe("queue");
    expect((r as { reason: string }).reason).toContain("no free node");
  });
  test("primary above its ceiling: nothing starts", () => {
    const r = placeHeavyJob({ kind: "suite", primary: { usedMb: 9000, ceilingMb: 8000 }, machines: [node("a")] });
    expect(r.where).toBe("refused");
  });
});
