/**
 * @covers RUSTSRV-03
 */
import { expect, test } from "bun:test";
import { rustFrontEnabled, rustGateEnabled } from "./rust-front";

test("off unless the setting says so", () => {
  for (const row of [null, undefined, "{}", "null", "not json", `{"rustFrontEnabled":"yes"}`]) expect(rustFrontEnabled({}, row)).toBe(false);
  expect(rustFrontEnabled({}, `{"rustFrontEnabled":true}`)).toBe(true);
});

test("the environment wins, in both directions", () => {
  expect(rustFrontEnabled({ TOPICS_RUST_FRONT: "0" }, `{"rustFrontEnabled":true}`)).toBe(false);
  expect(rustFrontEnabled({ TOPICS_RUST_FRONT: "1" }, null)).toBe(true);
});

test("the gate has its own switch, off unless said, and the environment wins", () => {
  for (const row of [null, "{}", "not json", `{"rustFrontEnabled":true}`, `{"rustGateEnabled":"yes"}`]) expect(rustGateEnabled({}, row)).toBe(false);
  expect(rustGateEnabled({}, `{"rustGateEnabled":true}`)).toBe(true);
  expect(rustGateEnabled({ TOPICS_RUST_GATE: "0" }, `{"rustGateEnabled":true}`)).toBe(false);
  expect(rustGateEnabled({ TOPICS_RUST_GATE: "1" }, null)).toBe(true);
});
