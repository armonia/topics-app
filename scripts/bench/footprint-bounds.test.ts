/**
 * The footprint job turns red when a figure leaves its interval, and on a missing figure.
 * @covers MEM-BENCH-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkBounds, committedValues } from "./footprint-bounds";
import type { Bounds } from "./footprint-bounds";

const bounds = JSON.parse(readFileSync("bench/footprint-bounds.json", "utf8")) as Bounds;

describe("footprint bounds", () => {
  test("the committed measurements sit inside the quoted intervals", () => {
    const { appFootprintMB: _app, projects: _projects, ...committedBounds } = bounds;
    const checks = checkBounds(committedValues(process.cwd()), committedBounds);
    expect(checks.filter((c) => !c.ok)).toEqual([]);
  });
  test("a value outside the interval is red", () => {
    const [c] = checkBounds({ appFootprintMB: 900 }, { appFootprintMB: bounds.appFootprintMB });
    expect(c?.ok).toBe(false);
  });
  test("a missing value is red", () => {
    const [c] = checkBounds({}, { appFootprintMB: bounds.appFootprintMB });
    expect(c?.ok).toBe(false);
  });
});
