/**
 * @covers RUSTSRV-03
 */
import { expect, test } from "bun:test";
import { rustFrontEnabled } from "./rust-front";

test("off unless the setting says so", () => {
  for (const row of [null, undefined, "{}", "null", "not json", `{"rustFrontEnabled":"yes"}`]) expect(rustFrontEnabled({}, row)).toBe(false);
  expect(rustFrontEnabled({}, `{"rustFrontEnabled":true}`)).toBe(true);
});

test("the environment wins, in both directions", () => {
  expect(rustFrontEnabled({ TOPICS_RUST_FRONT: "0" }, `{"rustFrontEnabled":true}`)).toBe(false);
  expect(rustFrontEnabled({ TOPICS_RUST_FRONT: "1" }, null)).toBe(true);
});
