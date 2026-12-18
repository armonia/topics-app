/**
 * CLOUD FIRST (14/12/2026): a card free to leave the Mac goes to the Claude
 * cloud BEFORE any node while the weekly verdict (`cloud-quota.ts`, the
 * threshold of Jarvis' placement) is a fresh «under 90%». Without that verdict
 * the previous order holds: nodes first, the cloud on the provider hold alone.
 *
 * @covers MACHINE-33
 */
import { describe, it, expect } from "bun:test";
import { CARD, CLOUD, PC, PID, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { overflowEligible } from "./dispatch-overflow";
import { createCloudQuotaReader, parseCloudQuota, CLOUD_QUOTA_MAX_AGE_MS } from "./cloud-quota";

describe("cloud first: the dispatcher's real round", () => {
  it("(1) a normal card, cloud with a seat and a fresh quota under the threshold: the cloud, not the free PC", async () => {
    const h = harness({ cloudQuota: "ok" });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(CLOUD);
  });

  it("(2) a card marked «this Mac only» stays on the Mac even with the cloud first", async () => {
    const h = harness({ cloudQuota: "ok" });
    h.seed(CARD, { stayLocal: true });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
    expect(h.created).toEqual([]);
  });

  it("(2b) a board marked «this Mac only» keeps its cards on the Mac", async () => {
    const h = harness({ cloudQuota: "ok" });
    h.svc.updateBoardSettings(PID, { dispatchStayLocal: true });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
  });

  it("(3) a card with uncommitted work never goes to the cloud", async () => {
    const h = harness({ cloudQuota: "ok" });
    h.seed(CARD);
    h.db.run("UPDATE tasks SET status = 'in_progress' WHERE id = ?", [CARD]);
    h.svc.deliverToReviewBySystem({ taskId: CARD, reason: "turn ended without a commit", uncommittedFiles: 3 });
    h.svc.reviewDecision({ taskId: CARD, by: "attilio", decision: "reject", comment: "redo" });
    h.svc.update({ taskId: CARD, actor: "human", by: "attilio", patch: { status: "todo" } });
    await settleTwoRounds(h);
    await h.tick();
    expect(h.task(CARD).machineId).not.toBe(CLOUD);
    expect(h.created).toEqual([]);
  });

  it("(3b) eligibility alone: prior uncommitted files keep the card off every other machine", () => {
    const base = { machineId: null };
    expect(overflowEligible(base, {}, "mac")).toBe(true);
    expect(overflowEligible({ ...base, priorUncommittedFiles: 2 }, {}, "mac")).toBe(false);
    expect(overflowEligible({ ...base, deliveryUncommittedFiles: 2 }, {}, "mac")).toBe(false);
  });

  it("(4a) every placement account opted out of the cloud (verdict not ok): no cloud, the PC", async () => {
    // The verdict as placement prints it when no account is cloud-enabled.
    const h = harness({ cloudQuota: parseCloudQuota('{"ok":false,"why":"nessun account abilitato al cloud"}') });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
    const h2 = harness({ cloudQuota: parseCloudQuota('{"ok":false,"why":"no cloud account"}'), pcOnline: false });
    h2.seed(CARD);
    await settleTwoRounds(h2);
    expect(h2.task(CARD).machineId).toBeNull();
  });

  it("(4) weekly verdict «over» (>= 90% or a reading older than 2 h): no cloud, the PC", async () => {
    const h = harness({ cloudQuota: "over" });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
  });

  it("(4b) verdict «over» and the PC offline: the card stays on the Mac, the cloud is not used", async () => {
    const h = harness({ cloudQuota: "over", pcOnline: false });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
  });

  it("(5) a read error: the previous order (PC first, cloud as the fallback), never a stuck card", async () => {
    const h = harness({ cloudQuota: () => { throw new Error("placement missing"); } });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
    const h2 = harness({ cloudQuota: "unknown", pcOnline: false });
    h2.seed(CARD);
    await settleTwoRounds(h2);
    expect(h2.task(CARD).machineId).toBe(CLOUD);
  });

  it("a provider hold on the cloud still wins over a good weekly verdict: the PC", async () => {
    const h = harness({ cloudQuota: "ok", cloudCredit: false });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
  });

  it("the cloud full: the PC takes the card", async () => {
    const h = harness({ cloudQuota: "ok", cloudOnline: false });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(PC);
  });
});

describe("cloud-quota reader: the placement verdict, cached", () => {
  it("parses the placement JSON: ok, over, anything else unknown", () => {
    expect(parseCloudQuota('{"ok":true,"account":"auto-5","used":0.4}')).toBe("ok");
    expect(parseCloudQuota('{"ok":false,"why":"tutti gli account sopra il 90% della settimana"}')).toBe("over");
    expect(parseCloudQuota('{"ok":false,"why":"quota illeggibile (stato vecchio o assente)"}')).toBe("over");
    expect(parseCloudQuota("not json")).toBe("unknown");
    expect(parseCloudQuota("{}")).toBe("unknown");
  });

  it("unknown until the first answer, then the answer; a failed command or an old answer is unknown", () => {
    let t = 0;
    let answer: { err: Error | null; out: string } = { err: null, out: '{"ok":true}' };
    let pendingCb: ((err: Error | null, out: string) => void) | null = null;
    const read = createCloudQuotaReader({ now: () => t, run: (_bin, cb) => { pendingCb = cb; } });
    expect(read()).toBe("unknown");
    pendingCb!(answer.err, answer.out);
    expect(read()).toBe("ok");
    t += CLOUD_QUOTA_MAX_AGE_MS + 1;
    expect(read()).toBe("unknown"); // the refresh is asked, its answer not in yet
    answer = { err: new Error("ENOENT"), out: "" };
    pendingCb!(answer.err, answer.out);
    expect(read()).toBe("unknown");
  });

  it("a runner that throws reads as unknown", () => {
    const read = createCloudQuotaReader({ now: () => 0, run: () => { throw new Error("spawn failed"); } });
    expect(read()).toBe("unknown");
  });
});
