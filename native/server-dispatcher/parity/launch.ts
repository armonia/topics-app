/**
 * The launch part: start error text and the two kickoffs, rendered by Rust from
 * the facts Bun read for each card and held to the text Bun wrote.
 */
import { describe, expect, test } from "bun:test";
import * as board from "../../../shared/board";
import type { Driver } from "../driver";
import { cases as recorded } from "./cases";

const check = (cmd: string) => ({ name: cmd, cmd });
const cases = [
  { name: "a bare card", task: { id: "c1", projectId: "p", text: "Fix it" } },
  {
    name: "every optional block",
    task: { id: "c2", projectId: "p", text: "Do {it} $ID", description: "  details\n", bar: "tests green", planFirst: true, priorityAuto: true },
    children: [{ id: "s1", text: "step", status: "todo", description: "  first line  \nsecond" }, { id: "s2", text: "old", status: "done" }],
    comments: [{ id: "m-1", author: "user", kind: "comment", content: "no", media: ["/a.png", "/b.png", "/a.png"], createdAt: "2026-01-01T00:00:00Z" }],
    settings: { reviewChecks: [check("bun test"), check(board.E2E_CI_CHECK.cmd), check(board.UNIT_CI_CHECK.cmd)], kickoffRules: "rule one\nrule two", language: "it" },
  },
  { name: "two gates, no CI", task: { id: "c3", projectId: "p", text: "t" }, settings: { reviewChecks: [check("a"), check("b")], kickoffRules: "", language: "auto" } },
];

export function launchCases(driver: Driver) {
  describe("launch part", () => {
    test("start error text", async () => {
      for (const message of ["", "  a\n\t b ", "x".repeat(400), "y".repeat(401), `${"z".repeat(398)}\u{1F600}tail`]) {
        const got = await driver.call("launch.start_error_text", { message });
        // A cut through a surrogate pair travels as U+FFFD on both sides of the pipe.
        expect(got).toBe(recorded.take("start error text"));
      }
    });

    for (const c of cases) {
      test(`kickoff: ${c.name}`, async () => {
        const facts = recorded.take(`kickoff facts: ${c.name}`);
        // The minute may turn between the two readings of the clock.
        const still = (text: unknown) => String(text).replace(/\d{2}:\d{2} there now/, "HH:MM there now");
        expect(still(await driver.call("launch.kickoff", { task: c.task, facts }))).toBe(recorded.take(`kickoff: ${c.name}`));
        expect(still(await driver.call("launch.fanout_kickoff", { task: c.task, facts, idx: 2, total: 3 }))).toBe(recorded.take(`fanout kickoff: ${c.name}`));
      });
    }
  });
}
