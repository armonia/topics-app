/**
 * @covers CLITRANS-01
 */
import { describe, expect, test } from "bun:test";
import { runMacHealth } from "./mac-health";
import macHealthSource from "./assets/mac-health.py.txt" with { type: "text" };

describe("topics mac-health", () => {
  test("--help exits 0 with usage", () => {
    const r = runMacHealth(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("usage: topics mac-health");
  });
  test("unknown argument exits 2", () => {
    expect(runMacHealth(["--bogus"]).code).toBe(2);
  });
  test("--report without a file exits 2", () => {
    expect(runMacHealth(["--report"]).code).toBe(2);
  });
  test("the embedded script names no person and no fixed home", () => {
    expect(macHealthSource).not.toContain("Attilio");
    expect(macHealthSource).not.toMatch(/\/Users\/(?!Shared)\w+\//);
    expect(macHealthSource).toContain("MAC_HEALTH_HOME");
  });
});
