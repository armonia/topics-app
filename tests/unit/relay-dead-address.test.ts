/**
 * Binds RELAY-E2E-17 to the Rust tests that prove it (`cargo test` on native/server-relay):
 * this file fails when one of them is renamed or removed.
 * @covers RELAY-E2E-17
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("a silent address of the relay keeps its Rust tests", () => {
  const source = readFileSync(join(import.meta.dir, "../../native/server-relay/tests/dead_address.rs"), "utf8");
  expect(source).toContain("fn the_client_is_attached_again_past_an_address_that_drops_the_syn");
  expect(source).toContain("fn an_address_that_never_upgrades_is_passed_and_then_tried_last");
  expect(source).toContain("fn a_refusal_of_the_relay_is_not_asked_again_to_another_address");
});
