/**
 * The four shards' JUnit reports become one, with the totals summed: the
 * living-doc reads a single `bun-junit.xml`, as when `unit` was one job.
 *
 * @covers GATE-12
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeUnitReports } from "./merge-unit-junit.ts";

describe("mergeUnitReports", () => {
  test("sums the totals and keeps every suite", () => {
    const dir = mkdtempSync(join(tmpdir(), "junit-merge-"));
    try {
      const a = join(dir, "bun-junit-0.xml");
      const b = join(dir, "bun-junit-1.xml");
      writeFileSync(a, '<?xml version="1.0"?>\n<testsuites tests="2" failures="0"><testsuite name="a"/></testsuites>');
      writeFileSync(b, '<?xml version="1.0"?>\n<testsuites tests="3" failures="1"><testsuite name="b"/></testsuites>');
      const xml = mergeUnitReports([b, a]);
      expect(xml).toContain('tests="5" failures="1"');
      expect(xml.indexOf('name="a"')).toBeLessThan(xml.indexOf('name="b"'));
      expect(xml.match(/<testsuites\b/g)?.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no report is an error, not an empty green file", () => {
    expect(() => mergeUnitReports([])).toThrow();
  });
});
