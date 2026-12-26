/**
 * The e2e row also reads the visual workflow: a red `screens` or a `regenerate`
 * that failed is a red delivery, not "Checks pre-review verdi" (card f5e900e5).
 *
 * @covers KANBAN-15
 */
import { describe, expect, test } from "bun:test";
import { E2E_CI_CHECK } from "../../shared/board";
import { readCiEvidence } from "./ci-evidence";
import { SHA, green, job, run } from "./ci-evidence.testkit";

const visualRun = run({ id: 77, path: ".github/workflows/visual.yml" });
const read = (visualJobs: ReturnType<typeof job>[]) =>
  readCiEvidence(E2E_CI_CHECK, SHA, [run(), visualRun], green, new Map([[77, visualJobs]]));

describe("the e2e row reads visual.yml", () => {
  test("screens and regenerate failed: fail, not green", () => {
    expect(read([job("screens", "failure"), job("regenerate", "failure")]).kind).toBe("fail");
  });
  test("screens red with regenerate skipped: fail", () => {
    expect(read([job("screens", "failure"), job("regenerate", "skipped")]).kind).toBe("fail");
  });
  test("screens red, regenerate success but nothing committed: fail", () => {
    expect(read([job("screens", "failure"), job("regenerate", "success"), job("commit-baselines", "skipped")]).kind).toBe("fail");
  });
  test("screens red and the baselines committed: no verdict until the CI's commit is read", () => {
    expect(read([job("screens", "failure"), job("regenerate", "success"), job("commit-baselines", "success")]).kind).toBe("pending");
  });
  test("screens green: pass; no visual run: pass", () => {
    expect(read([job("screens", "success"), job("regenerate", "skipped")]).kind).toBe("pass");
    expect(readCiEvidence(E2E_CI_CHECK, SHA, [run()], green, new Map()).kind).toBe("pass");
  });
  test("screens still running: pending", () => {
    expect(read([job("screens", null, { status: "in_progress" })]).kind).toBe("pending");
  });
  test("a newer labeled run with screens skipped does not hide the red one", () => {
    const labeled = run({ id: 99, path: ".github/workflows/visual.yml" });
    const jobs = new Map([[77, [job("screens", "failure"), job("regenerate", "skipped")]], [99, [job("screens", "skipped")]]]);
    expect(readCiEvidence(E2E_CI_CHECK, SHA, [run(), visualRun, labeled], green, jobs).kind).toBe("fail");
  });
});
