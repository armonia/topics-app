/** @covers IDLE-04 */
// Guards the cputime parser of idle-cost.sh: a wrong parse skews every CPU percentile.
import { expect, test } from "bun:test";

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
