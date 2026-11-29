/**
 * The locality verdict on the overflow path: a card that only QUOTES a path
 * may leave this machine, one that must touch it stays, a hard name is a floor
 * a mislabelled "generic" does not lift, and the "stays here" line is written
 * only when the overflow is what holds the card. Sits next to the overflow
 * suite (check:bloat ceiling) on its shared harness.
 * @covers KANBAN-76
 */
import { describe, expect, it } from "bun:test";
import { machineBindingSource, overflowEligible, requiresThisMachine } from "./dispatch-overflow";
import { returnEmptyNodeRunToTodo } from "./task-dispatcher-remote-node-empty";
import { CARD, CLOUD, LOCAL, PC, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

const QUOTED = "A project folder was moved: it used to live in ~/cloud-sim/a, now in ~/cloud-sim/b. The bug is in the topics-app code.";
const PLIST = "Update the plist in ~/Library/LaunchAgents for the new executable path.";
const staysLine = (h: ReturnType<typeof harness>) => h.svc.get(CARD)!.comments.map((c) => c.content).filter((c) => c.startsWith("Resta su questa macchina"));

describe("overflow: the classifier is asked in the claim, before the overflow decision", () => {
  it("a never-launched card that only quotes a path goes to a node, with the verdict saved once", async () => {
    let asked = 0;
    const h = harness({ pickAutoModel: async () => { asked++; return { model: null, locality: "generic" }; } });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(CLOUD);
    expect(h.task(CARD).dispatchLocality).toBe("generic");
    expect(asked).toBe(1);
  });

  it("the same card without a classifier answer stays here (regex fallback)", async () => {
    const h = harness({ pickAutoModel: async () => { throw new Error("classifier offline"); } });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
    expect(h.task(CARD).dispatchLocality ?? null).toBeNull();
  });

  it("a card that must touch the machine stays, and the classifier is not asked for a hard name", async () => {
    let asked = 0;
    const h = harness({ pickAutoModel: async () => { asked++; return { model: null, locality: "generic" }; } });
    h.seed(CARD, { description: PLIST });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBeNull();
    expect(asked).toBe(0);
  });

  it("a classifier that answers nothing readable is not asked again on every tick", async () => {
    let asked = 0;
    const h = harness({ pickAutoModel: async () => { asked++; return { model: null, locality: "weird" }; } });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    await h.tick();
    expect(asked).toBe(1);
  });
});

describe("overflow: hard names are a floor the verdict does not lift", () => {
  it.each(["plist in LaunchAgents", "launchctl bootout the service", "ask launchd to reload", "edit ~/Library/Preferences", "the server .topics/.env file"])(
    "«%s» with a generic verdict stays here",
    (description) => {
      expect(overflowEligible({ machineId: null, description, dispatchLocality: "generic" }, {}, LOCAL)).toBe(false);
      expect(machineBindingSource({ description, dispatchLocality: "generic" })).toBe("hard-name");
    },
  );

  it("a quoted path with a generic verdict is not bound", () => {
    expect(requiresThisMachine({ description: QUOTED, dispatchLocality: "generic" })).toBe(false);
    expect(machineBindingSource({ description: QUOTED })).toBe("path");
    expect(machineBindingSource({ description: QUOTED, dispatchLocality: "local" })).toBe("verdict");
  });
});

describe("overflow: the «stays on this machine» line", () => {
  it("is written once, when the overflow holds the card, and says the source", async () => {
    const h = harness({ floor: true, pcOnline: false, cloudOnline: false });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    await h.tick();
    const lines = staysLine(h);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("cita un percorso della home");
  });

  it("names the classifier's verdict when it is the reason", async () => {
    const h = harness({ floor: true, pickAutoModel: async () => ({ model: null, locality: "local" }) });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    const lines = staysLine(h);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("il classificatore");
  });

  it("is not written for a card that is not held (no floor, still moves)", async () => {
    const h = harness({ floor: false, pickAutoModel: async () => ({ model: null, locality: "generic" }) });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    expect(staysLine(h)).toHaveLength(0);
  });
});

describe("dispatch locality on the row", () => {
  it("setDispatchLocality normalises a stray value to NULL", () => {
    const h = harness();
    h.seed(CARD);
    expect(h.svc.setDispatchLocality({ taskId: CARD, locality: "local" }).dispatchLocality).toBe("local");
    expect(h.svc.setDispatchLocality({ taskId: CARD, locality: "bogus" as never }).dispatchLocality ?? null).toBeNull();
  });

  it("absorbLocality (through the claim) never stores a stray verdict", async () => {
    const h = harness({ pickAutoModel: async () => ({ model: null, locality: "bogus" }) });
    h.seed(CARD, { description: QUOTED });
    await settleTwoRounds(h);
    expect(h.task(CARD).dispatchLocality ?? null).toBeNull();
  });
});

describe("empty node run: the classifier's verdict decides whether the card is pinned", () => {
  const run = async (h: ReturnType<typeof harness>) =>
    returnEmptyNodeRunToTodo({ svc: h.svc, releaseAndEmit: (a) => h.svc.release(a), emit: () => {}, log: () => {} }, h.task(CARD), "PC Windows");

  it("a quoted path with a generic verdict is not pinned «solo Mac»", async () => {
    const h = harness();
    h.seed(CARD, { machineId: PC, description: QUOTED });
    h.svc.setDispatchLocality({ taskId: CARD, locality: "generic" });
    h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [new Date().toISOString(), CARD]);
    expect(await run(h)).toBe(true);
    expect(h.task(CARD).stayLocal).toBe(false);
  });

  it("a hard name is pinned whatever the verdict says", async () => {
    const h = harness();
    h.seed(CARD, { machineId: PC, description: PLIST });
    h.svc.setDispatchLocality({ taskId: CARD, locality: "generic" });
    h.db.run("UPDATE tasks SET overflowed_at = ? WHERE id = ?", [new Date().toISOString(), CARD]);
    expect(await run(h)).toBe(true);
    expect(h.task(CARD).stayLocal).toBe(true);
  });
});
