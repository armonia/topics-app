/**
 * MACHINE-45: a card that names a coding runtime (Codex, jcode) leaves the full Mac only for a node
 * that reported that runtime ready. 18/12/2026: Codex cards overflowed to a node without Codex were
 * refused there («Codex is unavailable») and parked after repeated failed starts.
 *
 * @covers MACHINE-45
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearPlanUsage, clearProviderHold, resetProviderHoldStore } from "../lib/provider-hold";
import { CARD, PC, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { isModelUnavailable, machineLacksModel, pickNodeToWake, type OverflowMachine } from "./dispatch-overflow";

// The machine's own Claude quota must not reach these cards: an empty usage history, no hold.
let historyDir: string;
const previousHistoryDir = process.env.TOPICS_USAGE_HISTORY_DIR;
beforeAll(() => {
  historyDir = mkdtempSync(join(tmpdir(), "runtime-overflow-"));
  process.env.TOPICS_USAGE_HISTORY_DIR = historyDir;
});
afterAll(() => {
  if (previousHistoryDir === undefined) delete process.env.TOPICS_USAGE_HISTORY_DIR;
  else process.env.TOPICS_USAGE_HISTORY_DIR = previousHistoryDir;
  rmSync(historyDir, { recursive: true, force: true });
});
beforeEach(() => { resetProviderHoldStore(); clearProviderHold(); clearPlanUsage(); });

describe("a Codex card with the Mac full", () => {
  it("is not sent to a node that does not report Codex ready: it waits here", async () => {
    const h = harness({ pcRuntimes: ["claude-code"] });
    h.seed(CARD, { model: "codex" });
    await settleTwoRounds(h);
    expect(h.created.length).toBe(0);
    expect(h.task(CARD).machineId).not.toBe(PC);
  });

  it("is not sent to a node that reported no runtimes at all", async () => {
    const h = harness();
    h.seed(CARD, { model: "codex:gpt-5" });
    await settleTwoRounds(h);
    expect(h.created.length).toBe(0);
    expect(h.task(CARD).machineId).not.toBe(PC);
  });

  it("goes to a node that reports Codex ready", async () => {
    const h = harness({ pcRuntimes: ["claude-code", "codex"] });
    h.seed(CARD, { model: "codex" });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
  });
});

describe("a Claude card with the Mac full", () => {
  it("still overflows to the node, whatever runtimes it reported", async () => {
    const h = harness({ pcRuntimes: ["claude-code"] });
    h.seed(CARD, { model: "sonnet" });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
  });
});

describe("the runtime rule", () => {
  const node = (over: Partial<OverflowMachine>): OverflowMachine => ({ id: "n1", name: "n1", kind: "node", online: false, wakeable: true, ...over });

  it("covers jcode and gpt ids, and never the cloud", () => {
    expect(machineLacksModel(node({ runtimes: ["claude-code"] }), "jcode:claude-sonnet-5")).toBe(true);
    expect(machineLacksModel(node({ runtimes: ["jcode"] }), "jcode:claude-sonnet-5")).toBe(false);
    expect(machineLacksModel(node({ runtimes: ["claude-code"] }), "gpt-5.1-codex")).toBe(true);
    expect(machineLacksModel({ id: "c", name: "c", kind: "cloud", online: true }, "codex")).toBe(false);
  });

  it("does not wake a sleeping node for a runtime it lacks", () => {
    const opts = { model: "codex", load: () => 0, due: () => true };
    expect(pickNodeToWake([node({ runtimes: ["claude-code"] })], opts)).toBeNull();
    expect(pickNodeToWake([node({ runtimes: ["codex"] })], opts)?.id).toBe("n1");
  });

  it("reads the node's «Codex is unavailable» refusal as a verdict on that machine", () => {
    expect(isModelUnavailable("Codex is unavailable. Connect it in Settings before starting the task.")).toBe(true);
  });
});
