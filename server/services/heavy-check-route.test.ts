/** @covers MACHINE-42 MACHINE-43 */
import { afterEach, describe, expect, test } from "bun:test";
import { E2E_CI_CHECK, UNIT_CI_CHECK } from "../../shared/board";
import { TOUCHED_TESTS_CHECK } from "./review-checks";
import {
  _resetHeavyChecks, checkP50PeakGB, clearOffloaded, heavyCheckLocalMaxGB, heavyCheckQueueView, heavyKindOf, markOffloaded,
  offloadNote, recordCheckPeak, routeDeliveryChecks, routeHeavyChecks,
} from "./heavy-check-route";

afterEach(() => _resetHeavyChecks());

const lint = { name: "lint", cmd: "bun run lint" };
const unit = { name: "test:unit", cmd: "bun run test:unit" };
const build = { name: "build", cmd: "bun run build" };

describe("which checks are heavy by kind", () => {
  test("unit, e2e and build are; scans are not; a CI row is not a command", () => {
    expect(heavyKindOf(unit)).toBe("unit");
    expect(heavyKindOf(TOUCHED_TESTS_CHECK)).toBe("unit");
    expect(heavyKindOf({ name: "e2e", cmd: "bunx playwright test tests/e2e/x.spec.ts" })).toBe("e2e");
    expect(heavyKindOf(build)).toBe("build");
    expect(heavyKindOf(lint)).toBeNull();
    expect(heavyKindOf(UNIT_CI_CHECK)).toBeNull();
  });
});

describe("a heavy check stays local only under a measured threshold", () => {
  test("unmeasured unit with the board reading unit from CI: off the Mac", () => {
    const { checks, routes } = routeHeavyChecks([lint, TOUCHED_TESTS_CHECK, UNIT_CI_CHECK], 1);
    expect(checks.map((c) => c.cmd)).toEqual([lint.cmd, UNIT_CI_CHECK.cmd]);
    expect(routes.find((r) => r.check === TOUCHED_TESTS_CHECK)).toMatchObject({ where: "offloaded", via: UNIT_CI_CHECK, why: "presumed-heavy" });
    expect(routes.find((r) => r.check === lint)).toMatchObject({ where: "local", why: "presumed-light" });
  });

  test("measured light (median under the threshold): stays here", () => {
    for (const gb of [0.4, 0.6, 0.5]) recordCheckPeak(TOUCHED_TESTS_CHECK.cmd, gb);
    expect(checkP50PeakGB(TOUCHED_TESTS_CHECK.cmd)).toBe(0.5);
    const { checks, routes } = routeHeavyChecks([TOUCHED_TESTS_CHECK, UNIT_CI_CHECK], 1);
    expect(checks).toContain(TOUCHED_TESTS_CHECK);
    expect(routes[0]).toMatchObject({ where: "local", why: "measured-light" });
  });

  test("a light-by-name check that measured heavy leaves too, when its kind has a row", () => {
    for (const gb of [1.5, 1.4, 2]) recordCheckPeak(unit.cmd, gb);
    const { routes } = routeHeavyChecks([unit, UNIT_CI_CHECK], 1);
    expect(routes[0]).toMatchObject({ where: "offloaded", why: "measured-heavy", p50GB: 1.5 });
  });

  test("two measurements are not enough: the presumption by kind holds", () => {
    recordCheckPeak(unit.cmd, 0.2);
    recordCheckPeak(unit.cmd, 0.2);
    expect(checkP50PeakGB(unit.cmd)).toBeNull();
    expect(routeHeavyChecks([unit, UNIT_CI_CHECK], 1).routes[0]!.where).toBe("offloaded");
  });

  test("never to a CI row the board did not declare: the check stays, queued behind the memory floor", () => {
    const { checks, routes } = routeHeavyChecks([lint, unit, build, E2E_CI_CHECK], 1);
    expect(checks).toContain(unit);
    expect(checks).toContain(build);
    expect(routes.find((r) => r.check === unit)!.where).toBe("local-no-offload");
    expect(routes.find((r) => r.check === build)!.where).toBe("local-no-offload");
  });

  test("the threshold comes from the environment when set", () => {
    expect(heavyCheckLocalMaxGB({})).toBe(1);
    expect(heavyCheckLocalMaxGB({ TOPICS_HEAVY_CHECK_LOCAL_MAX_GB: "2.5" })).toBe(2.5);
    expect(heavyCheckLocalMaxGB({ TOPICS_HEAVY_CHECK_LOCAL_MAX_GB: "nope" })).toBe(1);
  });

  test("the card is told what left and why", () => {
    const { routes } = routeHeavyChecks([TOUCHED_TESTS_CHECK, UNIT_CI_CHECK], 1);
    expect(offloadNote(routes, 1)).toContain(TOUCHED_TESTS_CHECK.name);
    expect(offloadNote(routes, 1)).toContain("unit-ci");
    expect(offloadNote([], 1)).toBeNull();
  });
});

describe("the test queue the board shows", () => {
  test("local runs weigh their tree, offloaded ones weigh nothing here, a round's end empties its rows", () => {
    for (const gb of [0.7, 0.8, 0.6]) recordCheckPeak(lint.cmd, gb);
    const { routes } = routeHeavyChecks([TOUCHED_TESTS_CHECK, UNIT_CI_CHECK], 1);
    markOffloaded("B", routes);
    const view = heavyCheckQueueView([{ taskId: "A", name: "lint", cmd: lint.cmd, treeKB: 700_000 }, { name: "no card", treeKB: 1 }], 1);
    expect(view.localMaxMB).toBe(1000);
    expect(view.localMB).toBe(717);
    expect(view.entries).toEqual([
      { taskId: "A", name: "lint", where: "local", memMB: 717, p50PeakMB: 700 },
      { taskId: "B", name: TOUCHED_TESTS_CHECK.name, where: "offloaded", memMB: null, p50PeakMB: null },
    ]);
    clearOffloaded("B");
    expect(heavyCheckQueueView([], 1).entries).toEqual([]);
  });
});

describe("a delivery round's list", () => {
  test("the touched command goes with its row, and a note that fails to write never stops the round", () => {
    const out = routeDeliveryChecks("C", [lint, UNIT_CI_CHECK, TOUCHED_TESTS_CHECK], TOUCHED_TESTS_CHECK, () => { throw new Error("db gone"); }, 1);
    expect(out.touched).toBeNull();
    expect(out.checks).toEqual([lint, UNIT_CI_CHECK]);
    expect(heavyCheckQueueView([], 1).entries.map((e) => e.taskId)).toEqual(["C"]);
  });

  test("a board without the unit row keeps the touched command", () => {
    const notes: string[] = [];
    const out = routeDeliveryChecks("D", [lint, E2E_CI_CHECK, TOUCHED_TESTS_CHECK], TOUCHED_TESTS_CHECK, (n) => notes.push(n), 1);
    expect(out.touched).toBe(TOUCHED_TESTS_CHECK);
    expect(notes).toEqual([]);
  });
});
