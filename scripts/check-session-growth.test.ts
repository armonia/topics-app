import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  judge,
  readMeasure,
  updatedBudget,
  type GrowthBaseline,
  type GrowthMeasure,
} from "./check-session-growth";

/**
 * THE GATE, TESTED ON THE GATE.
 *
 * The real red, with a leak really injected into a real page, comes from
 * `TOPICS_GROWTH_LEAK_NODES=120 bun run check:growth`. Below are the cases that
 * run cannot cover without a browser: each ratio on its own, the precedence of
 * blockers over overruns, the two halves of the fraction that can lie
 * independently, the never-recorded baseline, and the stale measurement.
 *
 * The fixtures are synthetic ON PURPOSE. `judge`'s job is to decide, not to
 * measure.
 *
 * @covers LEAK-01
 */

const BASELINE = JSON.parse(
  readFileSync(join(import.meta.dir, "session-growth-baseline.json"), "utf8"),
) as GrowthBaseline;

/** The same baseline once a human has recorded it, which is the normal state. */
const RECORDED: GrowthBaseline = { ...BASELINE, recorded: true };

/**
 * And the state it ships in before anyone has run the bench. Derived, not read:
 * its sibling gate asserted `BASELINE.recorded === false` against the file on
 * disk, and the day the baseline was actually recorded (2026-08-15) that
 * assertion failed, i.e. doing the very thing the gate asks for broke its own
 * test. What is worth pinning is the RULE, and the rule needs a fixture.
 */
const UNRECORDED: GrowthBaseline = { ...BASELINE, recorded: false };

/** A flat session: fifty cycles, heap barely moved, DOM and listeners unchanged. */
const FLAT: GrowthMeasure = {
  measured_at: "2026-08-15T10:00:00.000Z",
  leak_injected_nodes: 0,
  protocol: { cycles: 50, baseline_cycle: 5, final_cycle: 50 },
  ratio: { heap: 1.06, dom_nodes: 1.0, listeners: 1.0, retained_nodes: 1.01 },
  witness: {
    cycles_completed: 50,
    panes_reopened: 50,
    messages_streamed: 100,
    gc_forced: true,
    first: { cycle: 5, heap_bytes: 48_000_000, dom_nodes: 2_140, listeners: 610 },
    last: { cycle: 50, heap_bytes: 50_900_000, dom_nodes: 2_140, listeners: 610 },
  },
};

interface Patch {
  measured_at?: string;
  ratio?: Partial<GrowthMeasure["ratio"]>;
  witness?: Partial<GrowthMeasure["witness"]>;
}

const with_ = (patch: Patch): GrowthMeasure => ({
  ...FLAT,
  ...patch,
  ratio: { ...FLAT.ratio, ...(patch.ratio ?? {}) },
  witness: { ...FLAT.witness, ...(patch.witness ?? {}) },
});

describe("judge", () => {
  it("is green on a flat session once the baseline has been recorded", () => {
    const o = judge(FLAT, RECORDED);
    expect(o.code).toBe(0);
    expect(o.over).toEqual([]);
    expect(o.blockers).toEqual([]);
  });

  it("prints all three ratios even when they are green", () => {
    const o = judge(FLAT, RECORDED);
    expect(o.rows).toHaveLength(3);
    expect(o.rows.join("\n")).toContain("heap");
    expect(o.rows.join("\n")).toContain("DOM nodes");
    expect(o.rows.join("\n")).toContain("listeners");
  });

  it("goes red on the heap alone: a store that appends and never trims", () => {
    const o = judge(with_({ ratio: { heap: 2.4 } }), RECORDED);
    expect(o.code).toBe(1);
    expect(o.over).toHaveLength(1);
    expect(o.over[0]).toContain("heap");
  });

  it("goes red on DOM nodes alone: a subtree that outlived its owner", () => {
    // The shape the injected leak produces, and the one a pane that does not
    // unmount cleanly produces too: the heap can stay flat if the nodes are small.
    // Above the recorded budget (1.40 since 2026-09-06, raised over the bench's
    // own noise band): the shape of an orphan subtree over 45 cycles.
    const o = judge(with_({ ratio: { dom_nodes: 1.6 } }), RECORDED);
    expect(o.code).toBe(1);
    expect(o.over[0]).toContain("dom_nodes");
  });

  it("goes red on listeners alone: the effect whose cleanup stopped running", () => {
    const o = judge(with_({ ratio: { listeners: 1.22 } }), RECORDED);
    expect(o.code).toBe(1);
    expect(o.over[0]).toContain("listeners");
  });

  it("refuses a run too short to say anything about a long session", () => {
    // Five cycles are flat by default. A gate that reports this as green is
    // worse than no gate: it certifies the thing it never looked at.
    const o = judge(
      with_({ witness: { cycles_completed: 6, panes_reopened: 6, messages_streamed: 12 } }),
      RECORDED,
    );
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("cycles completed");
  });

  it("refuses a run where the pane never actually reopened", () => {
    // The half of the cycle where leaks live. Everything else can have happened.
    const o = judge(with_({ witness: { panes_reopened: 0 } }), RECORDED);
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("panes reopened");
  });

  it("refuses a measurement taken without forcing a collection", () => {
    const o = judge(with_({ witness: { gc_forced: false } }), RECORDED);
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("collection was never forced");
  });

  it("refuses a denominator too small for a ratio", () => {
    // 400 KB of heap at cycle 5 means the page had not loaded. Every later
    // sample then divides by noise, and the ratio is a random number.
    const o = judge(
      with_({ witness: { first: { cycle: 5, heap_bytes: 400_000, dom_nodes: 2_140, listeners: 610 } } }),
      RECORDED,
    );
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("bytes");
  });

  it("treats a MISSING witness as an accusation, not as silence", () => {
    const broken = { ...FLAT, witness: { ...FLAT.witness } } as unknown as GrowthMeasure;
    delete (broken.witness as Partial<GrowthMeasure["witness"]>).cycles_completed;
    const o = judge(broken, RECORDED);
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("cycles_completed");
  });

  it("treats a ratio that is not a number as a broken bench, not a flat app", () => {
    const broken = { ...FLAT, ratio: { ...FLAT.ratio } } as unknown as GrowthMeasure;
    delete (broken.ratio as Partial<GrowthMeasure["ratio"]>).listeners;
    const o = judge(broken, RECORDED);
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("listeners");
  });

  it("puts blockers ahead of overruns", () => {
    const o = judge(
      with_({ witness: { gc_forced: false }, ratio: { heap: 9, dom_nodes: 4, listeners: 4 } }),
      RECORDED,
    );
    expect(o.code).toBe(2);
    expect(o.over.length).toBeGreaterThan(0);
    expect(o.blockers.length).toBeGreaterThan(0);
  });

  it("refuses a measurement older than the run", () => {
    const o = judge(FLAT, RECORDED, new Date("2026-08-15T12:00:00.000Z"));
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("BEFORE this run");
  });

  it("exits 2 while the baseline has never been recorded, however flat the numbers", () => {
    const o = judge(FLAT, UNRECORDED);
    expect(o.code).toBe(2);
    expect(o.unrecorded).toBe(true);
    expect(o.blockers).toEqual([]);
  });

  it("and judges normally once it HAS been recorded", () => {
    const o = judge(FLAT, RECORDED);
    expect(o.code).toBe(0);
    expect(o.unrecorded).toBeFalsy();
  });
});

/** A flat WebKit run: no heap and no listeners, attached and live nodes unchanged over 120 cycles. */
const WEBKIT_FLAT: GrowthMeasure = {
  engine: "webkit",
  measured_at: "2026-12-10T10:00:00.000Z",
  protocol: { cycles: 150, baseline_cycle: 30, final_cycle: 150 },
  ratio: { dom_nodes: 1.02, retained_nodes: 1.03 },
  witness: {
    cycles_completed: 150,
    panes_reopened: 150,
    messages_streamed: 300,
    gc_forced: true,
    first: { cycle: 30, heap_bytes: 0, dom_nodes: 640, listeners: 0, retained_nodes: 700, detached_nodes: 60 },
    last: { cycle: 150, heap_bytes: 0, dom_nodes: 650, listeners: 0, retained_nodes: 720, detached_nodes: 70 },
  },
};

const webkitWith = (patch: Patch): GrowthMeasure => ({
  ...WEBKIT_FLAT,
  ...patch,
  ratio: { ...WEBKIT_FLAT.ratio, ...(patch.ratio ?? {}) },
  witness: { ...WEBKIT_FLAT.witness, ...(patch.witness ?? {}) },
});

describe("judge on WebKit", () => {
  it("is green on a flat run, and judges only the two ratios WebKit can give", () => {
    const o = judge(WEBKIT_FLAT, RECORDED);
    expect(o.code).toBe(0);
    expect(o.rows).toHaveLength(2);
    expect(o.rows.join("\n")).not.toContain("heap");
  });

  it("does not wait for a Chromium recording: the WebKit budgets are declared", () => {
    expect(judge(WEBKIT_FLAT, UNRECORDED).code).toBe(0);
  });

  it("holds WebKit to a tighter DOM budget than Chromium's, over its longer run", () => {
    expect(BASELINE.webkit!.budget.dom_nodes).toBeLessThan(BASELINE.budget.dom_nodes);
    // x1.30 passes Chromium's x1.40 and must be red here.
    expect(judge(with_({ ratio: { dom_nodes: 1.3 } }), RECORDED).code).toBe(0);
    expect(judge(webkitWith({ ratio: { dom_nodes: 1.3 } }), RECORDED).code).toBe(1);
  });

  it("goes red on detached subtrees that stay alive while the attached DOM is flat", () => {
    const o = judge(webkitWith({ ratio: { retained_nodes: 5 } }), RECORDED);
    expect(o.code).toBe(1);
    expect(o.over).toHaveLength(1);
    expect(o.over[0]).toContain("retained_nodes");
  });

  it("keeps the live-nodes noise measured on unchanged code inside the recorded budget", () => {
    // Ratios read on main across CI runs of one afternoon, same commit (card 6a1c7005).
    for (const noise of [0.85, 1.26, 2.42, 3.08]) {
      const o = judge(webkitWith({ ratio: { retained_nodes: noise } }), RECORDED);
      expect({ noise, code: o.code, over: o.over }).toEqual({ noise, code: 0, over: [] });
    }
  });

  it("refuses a WebKit run as short as a Chromium one", () => {
    const o = judge(
      webkitWith({ witness: { cycles_completed: 50, panes_reopened: 50, messages_streamed: 100 } }),
      RECORDED,
    );
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("cycles completed");
  });

  it("does not ask WebKit for a heap floor it cannot have", () => {
    expect(judge(WEBKIT_FLAT, RECORDED).blockers).toEqual([]);
  });

  it("treats a missing live-nodes ratio as a broken bench, not a flat app", () => {
    const broken = { ...WEBKIT_FLAT, ratio: { dom_nodes: 1.0 } } as GrowthMeasure;
    const o = judge(broken, RECORDED);
    expect(o.code).toBe(2);
    expect(o.blockers.join(" ")).toContain("retained_nodes");
  });

  it("throws when the baseline has no WebKit profile to judge by", () => {
    const { webkit: _dropped, ...without } = RECORDED;
    expect(() => judge(WEBKIT_FLAT, without as GrowthBaseline)).toThrow(/webkit/);
  });
});

describe("updatedBudget", () => {
  it("adds the margin instead of multiplying it", () => {
    // A ratio near one multiplied by two is not a budget: 1.02 x 2 = 2.04 would
    // let a session double its heap every fifty cycles and still pass.
    const b = updatedBudget(with_({ ratio: { dom_nodes: 1.02 } }), BASELINE);
    expect(b.dom_nodes).toBeLessThan(1.2);
  });

  it("never writes 1.00 out of a perfectly flat measurement", () => {
    // A budget of exactly 1.00 makes ordinary run-to-run noise a red, and a gate
    // that cries for nothing gets switched off.
    const b = updatedBudget(with_({ ratio: { heap: 1, dom_nodes: 1, listeners: 1 } }), BASELINE);
    expect(b.heap).toBeGreaterThan(1);
    expect(b.dom_nodes).toBeGreaterThan(1);
    expect(b.listeners).toBeGreaterThan(1);
  });

  it("follows the measurement upwards when it is above the floor", () => {
    const b = updatedBudget(with_({ ratio: { heap: 1.4 } }), BASELINE);
    expect(b.heap).toBe(1.55);
  });
});

describe("readMeasure", () => {
  it("rejects valid JSON with the wrong shape", () => {
    const path = join(import.meta.dir, "session-growth-baseline.json");
    expect(() => readMeasure(path)).toThrow(/shape of a measurement/);
  });
});
