/** @covers IDLE-04 */
// Guards the cputime parser of idle-cost.sh: a wrong parse skews every CPU percentile.
import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";

const parse = (t: string) =>
  Bun.spawnSync(["bash", `${import.meta.dir}/idle-cost.sh`, "--parse-cputime", t]).stdout.toString().trim();

test.each([
  ["0:00.00", "0.00"],
  ["8399:07.58", "503947.58"], // macOS: minutes past 59
  ["1:02:03.50", "3723.50"],
  ["02:03:04", "7384.00"], // Linux: hours without fraction
  ["1-02:03:04", "93784.00"], // Linux: day prefix
])("parse %s", (input, seconds) => {
  expect(parse(input)).toBe(seconds);
});

const memKb = (footprintOutput: string, rssKb: string) => {
  const f = `${Bun.env.TMPDIR ?? "/tmp"}/idle-cost-fp-${process.pid}.txt`;
  writeFileSync(f, footprintOutput);
  const out = Bun.spawnSync(["bash", `${import.meta.dir}/idle-cost.sh`, "--footprint-kb", f, rssKb]).stdout.toString().trim();
  rmSync(f);
  return out;
};

test("memory is the footprint, not a high RSS", () => {
  // Measured 2026-12-04: RSS 2709 MB, footprint 500 MB.
  expect(memKb("bun [85827]: 64-bit    Footprint: 500 MB\n    phys_footprint: 500 MB\n    phys_footprint_peak: 1336 MB\n", "2774016")).toBe("512000");
  expect(memKb("    phys_footprint: 1.5 GB\n", "100")).toBe("1572864");
});

test("without footprint output the RSS is the fallback", () => {
  expect(memKb("", "2774016")).toBe("2774016");
});
