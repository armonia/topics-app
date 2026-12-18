/**
 * @covers CLITRANS-01
 */
import { describe, expect, test } from "bun:test";
import { runUiAudit } from "./ui-audit";

describe("topics ui-audit", () => {
  test("--help exits 0", () => {
    expect(runUiAudit(["--help"]).code).toBe(0);
  });

  test("prints the snippet with the options injected", () => {
    const r = runUiAudit(["--opts", '{"tol":2}']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('__UIAUDIT_OPTS__ = {"tol":2}');
    expect(r.out).toContain("window.__uiAudit");
  });

  test("invalid options exit 2", () => {
    expect(runUiAudit(["--opts", "{nope"]).code).toBe(2);
  });
});

test("--axe prints a snippet carrying axe-core and the run call", () => {
  const r = runUiAudit(["--axe"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("axe.run()");
  expect(r.out.length).toBeGreaterThan(100000);
});
