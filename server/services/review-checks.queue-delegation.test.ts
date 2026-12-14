/**
 * With the merge queue on, a CI evidence row left without a result enters review:
 * the merge group gives the verdict. Everything else bounces as before.
 *
 * @covers KANBAN-15
 */
import { describe, expect, test } from "bun:test";
import { queueSkipsRealign, unmeasuredDelegatedToQueue } from "./review-checks";
import { E2E_CI_CHECK, type CheckRun } from "../../shared/board";

const ok = (name: string): CheckRun => ({ name, cmd: name, ok: true, code: 0, ms: 10, timedOut: false, tail: "" });
const red = (name: string): CheckRun => ({ name, cmd: name, ok: false, code: 2, ms: 10, timedOut: false, tail: "" });
const localTimeout = (name: string): CheckRun => ({ name, cmd: name, ok: false, code: null, ms: 1_200_000, timedOut: true, tail: "" });
const e2eUnmeasured: CheckRun = { name: E2E_CI_CHECK.name, cmd: E2E_CI_CHECK.cmd, ok: false, code: null, ms: 3_600_000, timedOut: false, notMeasured: true, tail: "" };
const e2eRed: CheckRun = { ...e2eUnmeasured, code: 1, notMeasured: false };

describe("unmeasured CI row with the merge queue on", () => {
  test("queue on: the unmeasured e2e row enters review", () => {
    expect(unmeasuredDelegatedToQueue([ok("typecheck"), e2eUnmeasured], 2, "on")).toBe(true);
  });

  test("queue off or unreadable: bounces as today (fail closed)", () => {
    expect(unmeasuredDelegatedToQueue([ok("typecheck"), e2eUnmeasured], 2, "off")).toBe(false);
    expect(unmeasuredDelegatedToQueue([ok("typecheck"), e2eUnmeasured], 2, "unknown")).toBe(false);
  });

  test("a measured red never passes, even next to an unmeasured row", () => {
    expect(unmeasuredDelegatedToQueue([red("lint"), e2eUnmeasured], 2, "on")).toBe(false);
    expect(unmeasuredDelegatedToQueue([ok("typecheck"), e2eRed], 2, "on")).toBe(false);
  });

  test("a local command that timed out, or a short list, still bounces", () => {
    expect(unmeasuredDelegatedToQueue([localTimeout("test:unit"), e2eUnmeasured], 2, "on")).toBe(false);
    expect(unmeasuredDelegatedToQueue([ok("typecheck"), e2eUnmeasured], 3, "on")).toBe(false);
  });

  test("only CI rows are delegated: a local command left unmeasured still bounces", () => {
    const localUnmeasured: CheckRun = { ...ok("test:unit"), ok: false, code: null, notMeasured: true };
    expect(unmeasuredDelegatedToQueue([localUnmeasured, e2eUnmeasured], 2, "on")).toBe(false);
  });

  test("a CI row whose reader never started still bounces", () => {
    expect(unmeasuredDelegatedToQueue([ok("typecheck"), { ...e2eUnmeasured, spawnError: "ENOENT: gh" }], 2, "on")).toBe(false);
  });

  test("an all-green bar is not a delegation", () => {
    expect(unmeasuredDelegatedToQueue([ok("typecheck")], 1, "on")).toBe(false);
  });

  test("the pre-check realign is skipped only with the queue known on", () => {
    expect(queueSkipsRealign("on")).toBe(true);
    expect(queueSkipsRealign("off")).toBe(false);
    expect(queueSkipsRealign("unknown")).toBe(false);
  });
});
