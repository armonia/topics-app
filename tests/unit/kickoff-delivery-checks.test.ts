/**
 * The kickoff envelope must name the checks that sent cards back in review.
 * @covers PREVENV-01
 */
import { describe, expect, test } from "bun:test";
import { CODE_GATES_RULE } from "../../shared/board";
import { readDispatcherSource } from "../helpers/dispatcher-source";

describe("kickoff names the delivery checks", () => {
  test("the rule carries the four commands", () => {
    for (const cmd of ["check:spec-coverage", "check:migrations", "migration:new", "every sha and card id you cite exists"]) {
      expect(CODE_GATES_RULE).toContain(cmd);
    }
    expect(CODE_GATES_RULE).toContain("RED on the base");
  });

  test("the rule turns instructions into tested specs when the project has spec-flow", () => {
    expect(CODE_GATES_RULE).toContain("WHAT YOU ARE TOLD BECOMES A TESTED SPEC");
    expect(CODE_GATES_RULE).toContain("spec-flow.config.json");
    expect(CODE_GATES_RULE).toContain("@covers");
  });

  test("buildKickoff injects that rule", () => {
    expect(readDispatcherSource()).toContain("`- ${CODE_GATES_RULE}`");
  });
});
