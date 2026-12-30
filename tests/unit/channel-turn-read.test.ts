/**
 * Binds the turn engine's reading of Topics replies to the Rust tests that prove it (`channels` CI job); this
 * file fails when one of them is renamed or removed.
 * @covers CHANNELS-TURN-READ-01
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ENGINE = join(import.meta.dir, "../../services/channels/src/engine.rs");

test("a heavy or unreadable Topics reply keeps its Rust tests", () => {
  const file = readFileSync(ENGINE, "utf8");
  expect(file).toContain("fn a_reply_heavier_than_ten_megabytes_is_not_read_as_empty");
  expect(file).toContain("fn an_unreadable_reply_is_an_error_and_a_failed_status_keeps_its_code");
});
