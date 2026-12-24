/** Parity cases of the launch part: start error text and the two kickoffs. */
import { describe, expect, test } from "bun:test";
import * as board from "../../../shared/board";
import { pickFeedback, FEEDBACK_ANSWER_RULE } from "../../../server/services/delivery-feedback";
import { languageDirective } from "../../../server/lib/topics-agent-prompt";
import { lessonsBlock } from "../../../server/services/kickoff-lessons";
import { startErrorText } from "../../../server/services/task-dispatcher-launch";
import { createKickoff } from "../../../server/services/task-dispatcher-kickoff";
import { longCommandsRule, userClockLine } from "../../../server/services/task-dispatcher-support";
import type { Driver } from "../driver";

const boardText = {
  landActionLabel: (await import("../../../server/services/tasks")).LAND_ACTION_LABEL,
  commentAudienceRule: board.COMMENT_AUDIENCE_RULE,
  reviewCardFields: board.REVIEW_CARD_FIELDS,
  reviewCardNoDecision: board.REVIEW_CARD_NO_DECISION,
  genericGatesRule: board.GENERIC_GATES_RULE,
  acceptanceBarRule: board.ACCEPTANCE_BAR_RULE,
  e2eCiCmd: board.E2E_CI_CHECK.cmd,
  unitCiCmd: board.UNIT_CI_CHECK.cmd,
  mainClaimRule: board.MAIN_CLAIM_RULE,
  mainSyncRule: board.MAIN_SYNC_RULE,
  realDataRule: board.REAL_DATA_RULE,
  planApproveLabel: board.PLAN_APPROVE_LABEL,
  planReviseLabel: board.PLAN_REVISE_LABEL,
  outboundToolsRule: board.OUTBOUND_TOOLS_RULE,
  workRefRule: board.WORK_REF_RULE,
  feedbackAnswerRule: FEEDBACK_ANSWER_RULE,
};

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
        expect(got).toBe(Buffer.from(startErrorText(new Error(message)), "utf8").toString("utf8"));
      }
    });

    for (const c of cases) {
      test(`kickoff: ${c.name}`, async () => {
        const settings = c.settings ?? { reviewChecks: [], kickoffRules: "", language: "en" };
        const thread = { task: c.task, children: c.children ?? [], comments: c.comments ?? [] };
        const deps = { svc: { get: () => thread, getBoardSettings: () => settings } };
        const kickoff = createKickoff({ core: { deps } } as never);
        const task = c.task as never;
        const lang = kickoff.langFor("p");
        const checks = settings.reviewChecks;
        const facts = {
          board: boardText,
          children: thread.children,
          comments: thread.comments,
          feedbackTags: pickFeedback(thread.comments as never).map((f) => f.tag),
          barLine: "bar" in c.task ? board.acceptanceBarLine(c.task.bar as string) : null,
          checkCmds: checks.filter((x) => !board.isCiEvidenceCheck(x)).map((x) => x.cmd),
          ciE2e: checks.some((x) => x.cmd === board.E2E_CI_CHECK.cmd),
          ciUnit: checks.some((x) => x.cmd === board.UNIT_CI_CHECK.cmd),
          kickoffRules: settings.kickoffRules,
          formattedRules: board.formatKickoffRules(settings.kickoffRules),
          longCommands: longCommandsRule(),
          clockLine: userClockLine(),
          languageDirective: languageDirective(lang),
          lessons: lessonsBlock(),
        };
        // The minute may turn between the two readings of the clock.
        const still = (text: unknown) => String(text).replace(/\d{2}:\d{2} there now/, "HH:MM there now");
        expect(still(await driver.call("launch.kickoff", { task: c.task, facts }))).toBe(still(kickoff.buildKickoff(task)));
        expect(still(await driver.call("launch.fanout_kickoff", { task: c.task, facts, idx: 2, total: 3 }))).toBe(still(kickoff.buildFanoutKickoff(task, 2, 3)));
      });
    }
  });
}
