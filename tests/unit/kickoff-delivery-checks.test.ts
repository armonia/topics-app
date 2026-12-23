/**
 * The kickoff envelope must name the checks that sent cards back in review.
 * @covers PREVENV-01
 */
import { describe, expect, test } from "bun:test";
import { CODE_GATES_RULE, TOPICS_APP_KICKOFF_RULES } from "../../shared/board";
import { readDispatcherSource } from "../helpers/dispatcher-source";

describe("kickoff names the delivery checks", () => {
  test("the rule carries the four commands", () => {
    for (const cmd of ["check:spec-coverage", "check:migrations", "migration:new", "git cat-file -e"]) {
      expect(CODE_GATES_RULE).toContain(cmd);
    }
    expect(CODE_GATES_RULE).toContain("RED on the base");
  });

  test("the rule turns instructions into tested specs when the project has spec-flow", () => {
    expect(CODE_GATES_RULE).toContain("WHAT YOU ARE TOLD BECOMES A TESTED SPEC");
    expect(CODE_GATES_RULE).toContain("spec-flow.config.json");
    expect(CODE_GATES_RULE).toContain("@covers");
  });

  test("rules no code enforces stay in the kickoff, not only in docs/", () => {
    // Principle of the review of PR 3917: an agent reads the kickoff or the tool it is using, never docs/.
    for (const phrase of [
      "remove the part of your diff that is not test code", // how to prove a new test RED
      "never swap it for a short one", // emdash
      "ratchet: do not translate what exists", // comment-language
      "not what you write to the person",
      "a LATER COMMENT", // spec-flow
      "one you chose not to write is not mentioned",
      "A board with declared checks re-runs them", // the board re-runs only where checks are declared
      "never install or launch a browser",
      "targeted `bun test <file>` stays allowed",
    ]) expect(CODE_GATES_RULE).toContain(phrase);
  });

  test("the one-line rules keep their generic form", async () => {
    const { MAIN_SYNC_RULE, VERSION_BUMP_RULE } = await import("../../shared/board");
    expect(MAIN_SYNC_RULE).toContain("the project's pre-delivery gates");
    expect(MAIN_SYNC_RULE).toContain("git rebase origin/main");
    expect(VERSION_BUMP_RULE).toContain("the name you read in `package.json` (here `bun run bump");
  });

  test("buildKickoff injects that rule", () => {
    expect(readDispatcherSource()).toContain("kickoffRules");
    expect(TOPICS_APP_KICKOFF_RULES).toContain(CODE_GATES_RULE);
  });
});
