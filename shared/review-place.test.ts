/**
 * @covers KANBAN-REVIEW-PLACE-01
 */
import { describe, expect, test } from "bun:test";
import { autoLandVerdict, scheduledReviewCmd, type AutoLandBoard, type AutoLandComment } from "./land-stops";
import { decideReview, decideWhenOf, type ReviewFacts } from "./review-place";

const COMMIT = "abcdef1234567890";
const AT = "2026-03-01T10:00:00.000Z";
const BOARD: AutoLandBoard = { autoMerge: true, declaredChecks: 1, scheduledReview: false, requireVerdict: true };
const GREEN = [{ cmd: "lint", ok: true }, { cmd: scheduledReviewCmd(COMMIT), ok: true }];
/** A card that lands by itself: every case below changes one fact of it. */
const CLEAN: ReviewFacts = {
  status: "review", labels: [{ label: "invisibile" }], checksState: "pass", checksCommit: COMMIT, checks: GREEN,
  deliveryBranch: "topics/x", deliveryCommit: COMMIT, reviewAt: AT,
};
const agentAsks: AutoLandComment = { author: "agent", content: "```question\nKeep the old name?\n- yes\n- no\n```", createdAt: AT };
const personWrote: AutoLandComment = { author: "user", content: "wait", createdAt: "2026-03-01T11:00:00.000Z" };
const ownedBy = (step: "approval" | "review") => ({ work: "ai", review: "ai", approval: "ai", conflict: "ai", [step]: "person" } as const);
const unreviewed = { checks: [{ cmd: "lint", ok: true }] };

type Case = [name: string, card: Partial<ReviewFacts>, expected: string, board?: Partial<AutoLandBoard>, thread?: AutoLandComment[]];

const CASES: Case[] = [
  ["everything green", {}, "moving queued"],
  ["checks running", { checksState: "running" }, "moving checks"],
  ["checks queued", { checksState: null, checks: null, checksQueued: true }, "moving checks_queued"],
  ["red checks, nobody on them", { checksState: "fail" }, "you checks_red"],
  ["red checks going back to the agent", { checksState: "fail", redGoesBack: true }, "moving checks_red_back"],
  ["no checks and none queued", { checksState: null, checks: null }, "you checks_missing"],
  ["bar measured another commit", { checksCommit: "1111111222222" }, "you checks_missing"],
  ["bar measured another commit, queued", { checksCommit: "1111111222222", checksQueued: true }, "moving checks_queued"],
  ["no verdict yet, reviewer coming", { ...unreviewed, reviewerComes: true }, "moving review"],
  ["no verdict and no reviewer coming", unreviewed, "you no_reviewer"],
  ["a question a person owns", { humanAsk: "May I spend 20 euros?", humanAskClass: "money" }, "you question"],
  ["a technical question", { humanAsk: "Which parser?", humanAskClass: "technical" }, "moving queued"],
  ["the launch ceiling stopped it", { humanAsk: "Tetto della card: 17 tentativi, $4.32 spesi. Non riparte da sola.", humanAskClass: "decision" }, "you spent"], // allow-italian: the server's note
  ["a system note", { humanAsk: "The CI did not clear", humanAskClass: "system" }, "moving queued"],
  ["a system note that says look at the screenshot", { humanAsk: "look at the screenshot", humanAskClass: "system" }, "you asks_to_look"],
  ["the agent's last word is a question", {}, "you question", {}, [agentAsks]],
  ["a person wrote after the delivery", {}, "you you_wrote", {}, [personWrote]],
  ["a person wrote and the agent answers", { turnLive: true }, "moving agent_answering", {}, [personWrote]],
  ["a person took the card", { held: true }, "you taken"],
  ["bounce cap", { description: "aspetta: x \u2014 Questa card \u00e8 gi\u00e0 tornata in lavoro 3 volte" }, "you bounce_cap"], // allow-italian: the marker the server writes
  ["run ended on an error", { dispatchError: "quota" }, "you run_error"],
  ["open steps", { subtaskCount: 2, subtaskDoneCount: 1 }, "you open_steps"],
  ["open steps with an agent on them", { subtaskCount: 2, subtaskDoneCount: 1, turnLive: true }, "moving agent_working"],
  ["main is red", { mainRed: true }, "moving main_red"],
  ["left to a person", { leftToPerson: true }, "you reserved"],
  ["the land fell", { landFailed: true }, "you land_failed"],
  ["conflict being resolved", { conflicting: true }, "moving conflict"],
  ["conflict the rounds did not resolve", { conflicting: true, conflictStuck: true }, "you conflict_stuck"],
  ["conflict resolved, asks before landing", { conflictAsked: true }, "you conflict_resolved"],
  ["board merge off", {}, "you approve", { autoMerge: false }],
  ["board merge off, reviewer still to look", { ...unreviewed, reviewerComes: true }, "moving review", { autoMerge: false, scheduledReview: true }],
  ["board merge off, reviewer has looked", { reviewerComes: true }, "you approve", { autoMerge: false, scheduledReview: true }],
  ["board declares no bar", { checksState: null, checks: null }, "you approve", { declaredChecks: 0 }],
  ["card's own intent is off", { autoMergeIntent: "no" }, "you approve"],
  ["approval is a person's", { owners: ownedBy("approval") }, "you approve"],
  ["approval after verdict, verdict pending", { ...unreviewed, autoMergeIntent: "ai_ask", reviewerComes: true }, "moving review"],
  ["approval after verdict, verdict in", { autoMergeIntent: "ai_ask" }, "you approve"],
  ["review is a person's", { owners: ownedBy("review") }, "you review_yours"],
  ["visible work", { labels: [{ label: "visibile" }] }, "you look"],
  ["no delivery", { deliveryBranch: null, deliveryCommit: null }, "you approve"],
  ["already approved, land on its way", { approved: true, owners: ownedBy("approval") }, "moving approved"],
];

const boardOf = (over?: Partial<AutoLandBoard>): AutoLandBoard => ({ ...BOARD, ...over });

/** Every row padded: with a shorter one bun reads the last parameter as a `done` callback and waits for it. */
const ROWS = CASES.map(([name, card, expected, board = {}, thread = []]) => [name, card, expected, board, thread] as const);

describe("where a card in review stands", () => {
  test.each(ROWS)("%s", (_name, card, expected, board, thread) => {
    const d = decideReview({ ...CLEAN, ...card }, boardOf(board), thread)!;
    expect(`${d.section} ${d.code}`).toBe(expected);
  });

  test.each(ROWS)("never contradicts the land: %s", (_name, card, _expected, board, thread) => {
    const facts: ReviewFacts = { ...CLEAN, ...card };
    const d = decideReview(facts, boardOf(board), thread)!;
    const verdict = autoLandVerdict(facts, boardOf(board), thread);
    // "In the queue, it lands shortly" is said only of a card the land accepts.
    if (d.section === "moving" && d.code === "queued") expect(verdict.ok).toBe(true);
    // A refused card goes on by itself only when a fact names who is coming.
    if (d.section === "moving" && !verdict.ok) {
      expect(!!(facts.turnLive || facts.approved || facts.reviewerComes || facts.checksQueued || facts.redGoesBack || facts.checksState === "running")).toBe(true);
    }
  });

  test("the question is quoted whole, and only when a person owns it", () => {
    expect(decideReview({ ...CLEAN, humanAsk: "May I spend?", humanAskClass: "money" }, BOARD, []))
      .toEqual({ section: "you", code: "question", question: "May I spend?", lands: true });
    expect(decideReview(CLEAN, BOARD, [])).toEqual({ section: "moving", code: "queued", lands: true });
    expect(decideReview(CLEAN, boardOf({ autoMerge: false }), [])).toEqual({ section: "you", code: "approve", question: null, lands: false });
    expect(decideReview({ ...CLEAN, status: "done" }, BOARD, [])).toBeNull();
  });

  test("a card out of launches says how many it took, and none of the ceiling's words", () => {
    const d = decideReview({ ...CLEAN, humanAsk: "Tetto della card: 17 tentativi, $4.32 spesi.", humanAskClass: "decision" }, BOARD, [agentAsks]); // allow-italian: the server's note
    expect(d).toEqual({ section: "you", code: "spent", question: null, lands: true, tries: "17" });
  });

  test("decide when follows the board's switch", () => {
    expect(decideWhenOf(false)).toBe("always");
    expect(decideWhenOf(true)).toBe("needed");
  });
});
