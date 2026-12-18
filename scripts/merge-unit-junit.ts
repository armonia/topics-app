#!/usr/bin/env bun
/**
 * Merges the four unit shards' JUnit reports (`bun-junit-<n>.xml`, one per CI
 * job) into the single report the living-doc job reads. Totals are summed from
 * each root `<testsuites>`; the suites are concatenated in shard order.
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export function mergeUnitReports(reports: readonly string[]): string {
  if (reports.length === 0) throw new Error("no unit JUnit reports found");
  let tests = 0;
  let failures = 0;
  const bodies: string[] = [];
  for (const report of [...reports].sort()) {
    const xml = readFileSync(report, "utf8");
    const root = xml.match(/<testsuites\b[^>]*>/)?.[0];
    if (!root) throw new Error(`invalid JUnit report: ${report}`);
    tests += Number(root.match(/\btests="(\d+)"/)?.[1] ?? 0);
    failures += Number(root.match(/\bfailures="(\d+)"/)?.[1] ?? 0);
    bodies.push(xml.replace(/<\?xml[^>]*\?>/g, "").replace(/<testsuites\b[^>]*>/g, "").replace(/<\/testsuites>/g, "").trim());
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="test:unit" tests="${tests}" failures="${failures}">\n${bodies.join("\n")}\n</testsuites>\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  const out = outIndex >= 0 ? args[outIndex + 1] : null;
  const dir = args.find((arg) => !arg.startsWith("--"));
  if (!dir || !out) throw new Error("usage: merge-unit-junit.ts <directory> --out <file>");
  const files = readdirSync(resolve(dir)).filter((file) => /^bun-junit-\d+\.xml$/.test(file)).map((file) => join(resolve(dir), file));
  const xml = mergeUnitReports(files);
  mkdirSync(resolve(out, ".."), { recursive: true });
  writeFileSync(out, xml);
}
