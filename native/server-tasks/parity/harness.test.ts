import { expect, test } from "bun:test";
import { maskedInstant } from "./harness";

/** @covers RUSTSRV-05 */
test("an instant written on the stroke of a minute is the run's clock, not a literal of the case", () => {
  const started = Date.parse("2027-01-02T06:44:30.000Z");
  const now = Date.parse("2027-01-02T06:45:00.092Z");
  const mask = (t: string) => maskedInstant(t, started, now);
  expect(["2027-01-02T06:44:59.999Z", "2027-01-02T06:45:00.000Z", "2027-01-02T06:45:00.001Z"].map(mask)).toEqual(["<now>", "<now>", "<now>"]);
  // The clock was set back after the row was written.
  expect(mask("2027-01-02T06:45:02.500Z")).toBe("<now>");
  expect(["2027-01-02T06:46:00.000Z", "2027-01-02T07:45:02.500Z"].map(mask)).toEqual(["2027-01-02T06:46:00.000Z", "2027-01-02T07:45:02.500Z"]);
  // A literal stays itself, far away and in the hour before the run; a seed is its offset.
  expect(mask("2026-07-09T10:00:00.000Z")).toBe("2026-07-09T10:00:00.000Z");
  expect(mask("2027-01-02T06:10:00.000Z")).toBe("2027-01-02T06:10:00.000Z");
  expect(mask("2027-01-02T05:44:31.500Z")).toBe("<+1500>");
});
