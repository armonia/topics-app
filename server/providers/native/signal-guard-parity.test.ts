/**
 * The Rust turn host embeds the signal guard scripts (`native/turn-host/src/shell/`).
 * They are copies of the strings in `signal-guard.ts`: this keeps them equal.
 *
 * @covers CCLI-04
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GUARD, PREAMBLE } from "./signal-guard";

const shell = resolve(import.meta.dir, "../../../native/turn-host/src/shell");

test("the Rust host's guard scripts are the Bun host's", () => {
  expect(readFileSync(join(shell, "guard.sh"), "utf8")).toBe(GUARD);
  expect(readFileSync(join(shell, "preamble.sh"), "utf8")).toBe(PREAMBLE);
});
