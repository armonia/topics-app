/**
 * Behavioural parity of the second half of the `ci` group: the phase of the board,
 * the watch of main, the pictures of a card, the waits for a pull request and the
 * rerun of an empty CI, in Bun and in Rust on the same inputs.
 *
 *   cargo build --no-default-features --features ci --bin driver_ci   (in native/server-review)
 *   bun test native/server-review/parity/ci-phase.test.ts
 *
 * GitHub is always a fake: scripts in the PATH, or functions of this file.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { clean, fakeTools, seeded, startDriver, Tally } from "./ci-support";
import type { CardSeed, Comment, MainScript, Script, Seed, Side, Step } from "./ci-phase-support";

const tools = fakeTools();
Object.assign(process.env, { TOPICS_GITHUB_RATE: "1000", TOPICS_GITHUB_BURST: "1000", GH_CONFIG_DIR: tools.ghConfig, TOPICS_AUTOMATION_GATE: "" });
delete process.env.TOPICS_GITHUB_BULK_REMOTE;
delete process.env.TOPICS_GITHUB_QUEUE_MAX;
const realPath = process.env.PATH!;
const driver = startDriver({ ...process.env, PATH: `${tools.bin}:${realPath}` });

const { artifact, AT, boardDoors, bothSides, erased, hook, pictureDoors, realAttach, relatedSpecs, remoteOf, removeScratch, scratch } = await import("./ci-phase-support");
const { RED_BOUNCE_NOTE, INHERITED_RED_WAIT } = await import("../../../server/services/red-bounce");
const { scheduledReviewCmd } = await import("../../../server/services/auto-land");
const { gitEnv } = await import("../../../tests/setup/bun-test-preload");
const watch = await import("../../../server/services/main-ci-watch");
const quarantine = await import("../../../shared/ci-quarantine");
const cardEvidence = await import("../../../server/services/ci-card-evidence");
const prChecks = await import("../../../server/pr-waits/checks");
const prWaits = await import("../../../server/pr-waits/service");
const { createCiRerunAsk } = await import("../../../server/routes/tasks-ci-rerun");
const zeroJob = await import("../../../server/services/ci-zero-job-rerun");
const { createTaskService } = await import("../../../server/services/tasks");
const { freshDb } = await import("../../../server/routes/tasks-test-support");

const counts: Record<string, number> = {};
const warn = console.warn;
console.warn = () => undefined;
afterAll(() => {
  console.warn = warn;
  driver.stop();
  tools.remove();
  removeScratch();
  console.log("cases by block:", JSON.stringify(counts, null, 1));
});
const count = (block: string, n = 1) => { counts[block] = (counts[block] ?? 0) + n; };

const COMMIT = "abc1234def5678900000000000000000000000aa";
const OTHER = "bbb2222def5678900000000000000000000000bb";
const ID = "11111111-aaaa-4aaa-8aaa-111111111111";
const ID2 = "22222222-aaaa-4aaa-8aaa-222222222222";
const ID3 = "33333333-aaaa-4aaa-8aaa-333333333333";

const row = (name: string, ok = true, more: object = {}) => ({ name, cmd: `github-ci:${name}`, ok, code: ok ? 0 : 1, ms: 1, timedOut: false, tail: ok ? "" : "boom\n(fail) a > b [3ms]\nend", ...more });
const bar = (...rows: object[]) => JSON.stringify(rows);
/** A card in review, green on the commit it delivers. */
const card = (more: Partial<CardSeed> = {}): CardSeed => ({
  id: ID, delivery_branch: "topics/x", delivery_commit: COMMIT, checks_state: "pass", checks_commit: COMMIT, checks_json: bar(row("unit-ci")), ...more,
});
const redCard = (more: Partial<CardSeed> = {}) => card({ checks_state: "fail", checks_json: bar(row("unit-ci", false)), ...more });
const wanted = (more: Partial<CardSeed> = {}) => card({ land_intent: "human", land_intent_at: AT(30), land_intent_commit: COMMIT, stage: "ci", ...more });
const rounds = (n: number): Comment[] => Array.from({ length: n }, (_, i) => ({ author: "system", content: `${RED_BOUNCE_NOTE} (giro ${i + 1} di 3)` }));
const BEFORE = { ci: 1 as const };
const AFTER = { ci: 2 as const };
const BASE: Script = { repo: "/repo", dispatcher: true };
const on = (op: string, more: object = {}): Step => ({ op, project: "p1", task: ID, ...more });
const mark = (more: object = {}) => JSON.stringify({ commit: COMMIT, who: "human", repo: "/kept", at: AT(20), ...more });
const landed = (more: Partial<CardSeed> = {}) => card({ status: "done", landing_state: "landed", landing_witnessed: 1, ci_after: mark(), ...more });
const change = (sql: string): Step => (side: Side) => { side.db.run(sql); };
/** A land that leaves this on the card. The real door never throws: neither does this one when the write is refused. */
const lands = (sql: string) => (side: Side, _p: string, id: string) => {
  try { side.db.run(`UPDATE tasks SET ${sql} WHERE id = '${id}'`); } catch { /* the card stays as it was */ }
  return { queued: 1 };
};
const WITNESSED = "status = 'done', landing_state = 'landed', landing_witnessed = 1";

const NOW_S = Math.floor(Date.now() / 1000);
const [M1, M2, M3] = ["1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
const commits = (...shas: string[]) => shas.map((sha, i) => ({ sha, subject: `push ${i}`, at: NOW_S - 3600 * (i + 1) }));
const fail = (failed: string[], more: object = {}) => ({ state: "fail", failed, url: "https://github.example/o/r/actions/runs/42", ...more });

// ── the phase, scenario by scenario ─────────────────────────────────────────

type Scenario = [name: string, seed: Seed, script: Script, steps: Step[]];
const HOW = [undefined, "red", "scheduled", "answer", "no-outcome"];

const MODES: Scenario[] = [
  ["mode: no rule at all", { cards: [card()] }, BASE, [on("mode"), on("hasPhase"), on("enter")]],
  ["mode: off", { rules: { ci: 0 }, cards: [card()] }, BASE, [on("mode"), on("enter"), on("landThenMeasure")]],
  ["mode: before", { rules: BEFORE, cards: [card()] }, BASE, [on("mode"), on("hasPhase"), on("landThenMeasure")]],
  ["mode: after", { rules: AFTER, cards: [card()] }, BASE, [on("mode"), on("hasPhase")]],
  ["mode: no repository door", { rules: BEFORE, cards: [card()] }, { dispatcher: true }, [on("mode"), on("enter"), on("afterDelivery")]],
  ["mode: no CI rows", { rules: BEFORE, boards: { p1: { ci: false } }, cards: [card()] }, BASE, [on("mode"), on("enter")]],
  ["mode: no merge switch", { rules: BEFORE, boards: { p1: { merge: false } }, cards: [card()] }, BASE, [on("mode"), on("enter")]],
  ["mode: rules that cannot be read", { rules: { ci: 1, paths: "{broken" }, cards: [card(), redCard({ id: ID2, comments: rounds(3) })] }, BASE,
    [on("mode"), on("enter"), on("bounceRed", { task: ID2 }), on("watchMain")]],
];

const ENTER: Scenario[] = [
  ["enter: a person's land", { rules: BEFORE, cards: [card()] }, BASE, [on("enter"), on("pending")]],
  ["enter: the automatic land", { rules: BEFORE, cards: [card()] }, BASE, [on("enter", { recheck: true })]],
  ["enter: an automatic land over a person's decision", { rules: BEFORE, cards: [wanted()] }, BASE, [on("enter", { recheck: true })]],
  ["enter: already queued, no second note", { rules: BEFORE, cards: [card()] }, { ...BASE, pending: { before: { p1: [ID] } } }, [on("enter"), on("pending")]],
  ["enter: twice, the note is replaced", { rules: BEFORE, cards: [card()] }, BASE, [on("enter"), on("enter")]],
  ["enter: a deduced landed does not survive", { rules: BEFORE, cards: [card({ landing_state: "landed" })] }, BASE, [on("landedOnMain"), on("enter")]],
  ["enter: on main already", { rules: BEFORE, cards: [card({ landing_state: "landed", landing_witnessed: 1 })] }, BASE, [on("landedOnMain"), on("enter")]],
  ["enter: not in review", { rules: BEFORE, cards: [card({ status: "in_progress" })] }, BASE, [on("enter")]],
  ["enter: no branch", { rules: BEFORE, cards: [card({ delivery_branch: null })] }, BASE, [on("enter")]],
  ["enter: no commit", { rules: BEFORE, cards: [card({ delivery_commit: null })] }, BASE, [on("enter")]],
  ["enter: no such card, another project", { rules: BEFORE, cards: [card()], boards: { p1: {}, p2: {} } }, BASE, [on("enter", { task: ID3 }), on("enter", { project: "p2" })]],
];

const RETURN: Scenario[] = [
  ["return: nobody decided", { rules: BEFORE, cards: [card()] }, BASE, [on("return")]],
  ["return: no such card", { rules: BEFORE, cards: [] }, BASE, [on("return"), on("afterDelivery")]],
  ["return: no commit, not in review", { rules: BEFORE, cards: [wanted({ delivery_commit: null }), wanted({ id: ID2, status: "in_progress" })] }, BASE, [on("return"), on("return", { task: ID2 })]],
  ["return: on main, the card closes", { rules: BEFORE, cards: [wanted({ landing_state: "landed", landing_witnessed: 1 })] }, BASE, [on("return")]],
  ["return: on main, with an open step", { rules: BEFORE, cards: [wanted({ landing_state: "landed", landing_witnessed: 1 }), card({ id: ID2, status: "in_progress", parent_task_id: ID })] }, BASE, [on("return")]],
  ["return: a question, a red, a running bar", { rules: BEFORE, cards: [wanted({ human_ask: "ok?" }), wanted({ id: ID2, checks_state: "fail" }), wanted({ id: ID3, checks_state: "running" })] }, BASE,
    [on("return"), on("return", { task: ID2 }), on("return", { task: ID3 })]],
  ["return: an empty question is no question", { rules: BEFORE, cards: [wanted({ human_ask: "  " })] }, BASE, [on("return")]],
  ["return: an automatic decision", { rules: BEFORE, cards: [wanted({ land_intent: "auto" })] }, BASE, [on("return"), on("afterDelivery")]],
  ["return: the approved commit", { rules: BEFORE, cards: [wanted()] }, BASE, [on("return")]],
  ["return: another commit, not measured (one note per pair)", { rules: BEFORE, cards: [wanted({ land_intent_commit: OTHER, checks_commit: OTHER })] }, BASE,
    [on("return"), on("return"), change("UPDATE tasks SET checks_commit = NULL"), on("return"), change("UPDATE tasks SET checks_state = NULL, checks_commit = delivery_commit"), on("return")]],
  ["return: another commit, green, no door for the files", { rules: BEFORE, cards: [wanted({ land_intent_commit: OTHER })] }, BASE, [on("return")]],
  ["return: another commit, only technical files", { rules: BEFORE, cards: [wanted({ land_intent_commit: OTHER })] }, { ...BASE, between: ["server/lib/x.ts", "client/src/a.test.tsx"] }, [on("return")]],
  ["return: another commit that touches the interface", { rules: BEFORE, cards: [wanted({ land_intent_commit: OTHER })] }, { ...BASE, between: ["client/src/A.tsx", "client/src/B.css", "server/x.ts", "a/c.html", "d.vue"] }, [on("return"), on("afterDelivery")]],
  ["return: another commit that touches a path of the board", { rules: { ci: 1, paths: JSON.stringify([{ pattern: "server/money/**", why: "money" }]) }, cards: [wanted({ land_intent_commit: OTHER })] }, { ...BASE, between: ["server/money/x.ts"] }, [on("return")]],
  ["return: git cannot say what changed", { rules: BEFORE, cards: [wanted({ land_intent_commit: OTHER })] }, { ...BASE, between: null }, [on("return")]],
  ["return: the files door fails", { rules: BEFORE, cards: [wanted({ land_intent_commit: OTHER })] }, { ...BASE, between: "throw" }, [on("return")]],
  ["return: another commit and rules that cannot be read", { rules: { ci: 1, paths: "{broken" }, cards: [wanted({ land_intent_commit: OTHER })] }, BASE, [on("return")]],
  ["return: no phase on this board", { rules: { ci: 0 }, cards: [wanted()] }, BASE, [on("return"), on("afterDelivery")]],
  ["return: under the after rule it lands", { rules: AFTER, cards: [wanted()] }, { ...BASE, landDirect: lands(WITNESSED), whenLanded: { settled: { outcome: "landed" } } }, [on("return")]],
  ["delivery: the automatic land fails", { rules: BEFORE, cards: [card()] }, { ...BASE, autoLandFails: true }, [on("afterDelivery")]],
];

const BOUNCE: Scenario[] = [
  ["bounce: resumed session", { rules: BEFORE, cards: [redCard({ assigned_topic_id: "chat-1" })] }, BASE, [on("bounceRed")]],
  ["bounce: a resume that fails", { rules: BEFORE, cards: [redCard({ assigned_topic_id: "chat-1" })] }, { ...BASE, dispatcher: "resume-fails" }, [on("bounceRed")]],
  ["bounce: nobody bound, back in the queue", { rules: BEFORE, cards: [redCard()] }, BASE, [on("bounceRed")]],
  ["bounce: no dispatcher", { rules: BEFORE, cards: [redCard()] }, { repo: "/repo" }, [on("bounceRed")]],
  ["bounce: the decision to land survives", { rules: BEFORE, cards: [redCard({ land_intent: "human", land_intent_at: AT(30), land_intent_commit: COMMIT, stage: "ci" })] }, BASE, [on("bounceRed")]],
  ["bounce: refused when green, archived, live, asked, on another commit, gone", { rules: BEFORE, cards: [
    card(), redCard({ id: ID2, archived: 1 }), redCard({ id: ID3, human_ask: "eh?" }), redCard({ id: "live-card" }), redCard({ id: "stale-card", checks_commit: OTHER }), redCard({ id: "todo-card", status: "todo" })] },
    { ...BASE, live: ["live-card"] }, [ID, ID2, ID3, "live-card", "stale-card", "todo-card", "nobody"].map((task) => on("bounceRed", { task }))],
  ["bounce: a realign red has no commit", { rules: BEFORE, cards: [redCard({ checks_commit: null, checks_json: bar(row("realign", false)) })] }, BASE, [on("bounceRed")]],
  ["bounce: rows that are not measured", { rules: BEFORE, cards: [redCard({ checks_json: bar(row("e2e-ci", false, { notMeasured: true }), row("gates:fast", false)) })] }, BASE, [on("bounceRed")]],
  ["bounce: no rows at all", { rules: BEFORE, cards: [redCard({ checks_json: null })] }, BASE, [on("redCommentOf"), on("bounceRed")]],
  ["bounce: second and third round", { rules: BEFORE, cards: [redCard({ comments: rounds(1) }), redCard({ id: ID2, comments: rounds(2) })] }, BASE, [on("bounceRed"), on("bounceRed", { task: ID2 })]],
  ["bounce: rounds spent, a person is asked once", { rules: BEFORE, cards: [redCard({ comments: rounds(3) })] }, BASE, [on("bounceRed"), on("bounceRed")]],
  ["bounce: rounds spent, the reviewer owns the CI", { rules: { ci: 1, covers: ["ci"] }, cards: [redCard({ comments: rounds(3) })] }, BASE, [on("bounceRed")]],
  ["bounce: a person's word opens the rounds again", { rules: BEFORE, cards: [redCard({ comments: [...rounds(3), { author: "user", content: "retry", at: AT(10) }] })] }, BASE, [on("bounceRed")]],
  ["bounce: automation writing as the user does not", { rules: BEFORE, cards: [redCard({ comments: [...rounds(3), { author: "user", content: "retry", origin: "api", at: AT(10) }] })] }, BASE, [on("bounceRed")]],
  ["bounce: the cap of the board refuses", { rules: BEFORE, cards: [redCard({ comments: Array.from({ length: 8 }, () => ({ author: "agent", kind: "status", content: "review→in_progress" })) })] }, BASE, [on("bounceRed")]],
  ...HOW.map((as): Scenario => [`with reason, as ${as}`, { rules: BEFORE, cards: [
    card(), card({ id: ID2, human_ask: "which one?" }), card({ id: ID3, comments: rounds(3) }), card({ id: "live-card" }), card({ id: "todo-card", status: "todo" }), card({ id: "bound", assigned_topic_id: "chat-1", comments: rounds(2) })] },
    { ...BASE, live: ["live-card"] }, [ID, ID2, ID3, "live-card", "todo-card", "bound", "nobody"].map((task) => on("bounceWithReason", { task, as, why: "it conflicts\nwith main" }))]),
];

const mainRed = (failed: string[]): MainScript => ({ recent: commits(M1), verdicts: { [M1]: fail(failed) } });
const inherit = (main: Script["main"], more: Partial<CardSeed> = {}, others: CardSeed[] = [], steps: Step[] = [on("inheritedRedOf"), on("redCommentOf"), on("bounceRed")]): [Seed, Script, Step[]] =>
  [{ rules: BEFORE, cards: [redCard({ checks_json: bar(row("e2e-ci", false)), ...more }), ...others] }, { ...BASE, main }, steps];
const sameRed = (id: string, more: Partial<CardSeed> = {}) => redCard({ id, checks_json: bar(row("e2e-ci", false)), ...more });
const INHERITED: Scenario[] = [
  ["inherited: main shows it red", ...inherit(mainRed(["e2e (3)"]))],
  ["inherited: main is red on something else", ...inherit(mainRed(["other-job"]))],
  ["inherited: main is green", ...inherit({ recent: commits(M1), verdicts: { [M1]: { state: "pass" } } })],
  ["inherited: a pending tip does not hide the red below", ...inherit({ recent: commits(M1, M2, M3), verdicts: { [M1]: { state: "pending" }, [M2]: { state: "none" }, [M3]: fail(["e2e (1)"]) } })],
  ["inherited: no answer on main", ...inherit({ recent: commits(M1), verdicts: { [M1]: { state: "pending" } } })],
  ["inherited: no port", ...inherit(null)],
  ["inherited: the port fails", ...inherit("throw")],
  ["inherited: the commits of main fail", ...inherit({ recent: "throw" })],
  ["inherited: a verdict of main fails", ...inherit({ recent: commits(M1), verdicts: { [M1]: "throw" } })],
  ["inherited: two other cards with the same red", ...inherit(undefined, {}, [sameRed(ID2, { updated_at: AT(5) }), sameRed(ID3, { updated_at: AT(5) })])],
  ["inherited: other cards out of the count", ...inherit(undefined, {}, [
    sameRed(ID2, { updated_at: AT(5), archived: 1 }), sameRed(ID3, { updated_at: AT(5), status: "todo" }), sameRed("old", { updated_at: AT(181) }), sameRed("elsewhere", { updated_at: AT(5), project: "p2" }),
    sameRed("skipped", { updated_at: AT(5), checks_json: bar(row("e2e-ci", false, { notMeasured: true })) }), sameRed("broken", { updated_at: AT(5), checks_json: "{" }), sameRed("none", { updated_at: AT(5), checks_json: null }),
    sameRed("object", { updated_at: AT(5), checks_json: "{}" }), sameRed("one", { updated_at: AT(5) })])],
  ["inherited: a date that cannot be read counts", ...inherit(undefined, {}, [sameRed(ID2, { updated_at: "soon" }), sameRed(ID3, { updated_at: "soon" })])],
  ["inherited: one red of its own keeps it the card's", ...inherit(mainRed(["e2e"]), { checks_json: bar(row("e2e-ci", false), row("gates-ci", false)) })],
  ["inherited: still red on main, the card waits", ...inherit(mainRed(["e2e"]), { wait_reason: `${INHERITED_RED_WAIT}e2e-ci`, wait_since: AT(60), wait_streak: 3 }, [], [on("bounceRed")])],
  ["inherited: main unknown, the card waits", ...inherit(null, { wait_reason: `${INHERITED_RED_WAIT}e2e-ci`, wait_since: AT(60) }, [], [on("bounceRed")])],
  ["inherited: main repaired, measured again", ...inherit({ recent: commits(M1), verdicts: { [M1]: { state: "pass" } } }, { wait_reason: `${INHERITED_RED_WAIT}e2e-ci`, wait_since: AT(60), wait_streak: 3 }, [], [on("bounceRed"), on("bounceRed")])],
  ["inherited: another wait is not one", ...inherit(mainRed(["e2e"]), { wait_reason: "a build", wait_since: AT(60) }, [], [on("bounceRed")])],
  ["red comment: green, gone, own red", { rules: BEFORE, cards: [card(), redCard({ id: ID2 })] }, BASE, [on("redCommentOf"), on("redCommentOf", { task: "nobody" }), on("redCommentOf", { task: ID2 })]],
];

const B = (name: string, more: object = {}): Step => hook("before", name, ID, more as Record<string, unknown>);
const measured: Step = B("measure", { tasks: [ID] });
const LAND: Scenario[] = [
  ["before: the queue is told what it is", { rules: BEFORE, cards: [] }, { ...BASE, collectMs: 1234 }, [B("landed"), B("collectMs"), hook("after", "landed", ID), hook("after", "collectMs", ID)]],
  ["before: no collection time", { rules: BEFORE, cards: [] }, BASE, [B("collectMs"), hook("after", "collectMs", ID)]],
  ["before: measure, two cards, one without a commit, one gone", { rules: BEFORE, cards: [wanted(), wanted({ id: ID2, delivery_commit: null }), wanted({ id: ID3, delivery_commit: OTHER })] },
    { ...BASE, measure: () => ({ measured: [ID], conflicts: [{ taskId: ID3, why: "conflict in x" }], verdict: "fail", commit: M1, why: "log", fault: "push" }) }, [B("measure", { tasks: [ID2, ID, "nobody", ID3] })]],
  ["before: measure, no repository", { rules: BEFORE, cards: [wanted()] }, { ...BASE, repo: null }, [measured, B("measure", { tasks: [] })]],
  ["before: measure, no repository door", { rules: BEFORE, cards: [wanted()] }, { dispatcher: true }, [measured]],
  ["before: measure, the repository door fails", { rules: BEFORE, cards: [wanted()] }, { ...BASE, repo: "throw" }, [measured]],
  ["before: land without a measure asks again", { rules: BEFORE, cards: [wanted()] }, BASE, [B("land")]],
  ["before: land, the card moved on", { rules: BEFORE, cards: [wanted()] }, BASE, [measured, change(`UPDATE tasks SET delivery_commit = '${OTHER}'`), B("land"), B("land")]],
  ["before: land, no commit any more", { rules: BEFORE, cards: [wanted()] }, BASE, [measured, change("UPDATE tasks SET delivery_commit = NULL"), B("land")]],
  ["before: land and done", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: lands(WITNESSED), whenLanded: { settled: { outcome: "landed" } } }, [measured, B("land")]],
  ["before: land without waiting", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: lands(WITNESSED) }, [measured, B("land")]],
  ["before: the land fails", { rules: BEFORE, cards: [wanted()] }, { ...BASE, whenLanded: "throw" }, [measured, B("land")]],
  ["before: the land waits on GitHub", { rules: BEFORE, cards: [wanted()] }, { ...BASE, whenLanded: { settled: { outcome: "waiting" } } }, [measured, B("land")]],
  ["before: the land refused, a person reads why", { rules: BEFORE, cards: [wanted()] }, { ...BASE, whenLanded: { settled: { outcome: "skipped" } } }, [measured, B("land")]],
  ["before: the land asked with its own words", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: lands("human_ask = 'Land fermo'"), whenLanded: { settled: {} } }, [measured, B("land")]],
  ["before: a conflict sent it back", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: lands("status = 'in_progress'"), whenLanded: { settled: {} } }, [measured, B("land")]],
  ["before: merged with open steps", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: lands("landing_state = 'landed', landing_witnessed = 1"), whenLanded: { settled: {} } }, [measured, B("land")]],
  ["before: a landed only deduced is a refusal", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: lands("landing_state = 'landed'"), whenLanded: { settled: {} } }, [measured, B("land")]],
  ["before: the card is gone after the land", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landDirect: (side, _p, id) => { side.db.run("DELETE FROM tasks WHERE id = ?", [id]); return null; }, whenLanded: { settled: {} } }, [measured, B("land")]],
  ...([["a person wrote", {}], ["automation wrote", { origin: "api" }], ["a person moved it", { kind: "status" }], ["a person had written before", { at: AT(60) }]] as const).map(([what, more]): Scenario =>
    [`before: land after ${what}`, { rules: BEFORE, cards: [wanted({ comments: [{ author: "user", content: "wait", at: AT(1), ...more }] })] }, { ...BASE, landDirect: lands(WITNESSED) }, [measured, B("land")]]),
  ["before: a word on a decision without a time", { rules: BEFORE, cards: [wanted({ land_intent_at: null, comments: [{ author: "user", content: "wait", at: AT(1) }] })] }, { ...BASE, landDirect: lands(WITNESSED) }, [measured, B("land")]],
  ["before: the scheduled review has not cleared it", { rules: { ci: 1, minutes: 120 }, cards: [wanted({ land_intent: "auto" })] }, BASE, [measured, B("land")]],
  ["before: the scheduled review cleared it", { rules: { ci: 1, minutes: 120 }, cards: [wanted({ land_intent: "auto", checks_json: bar(row("unit-ci"), row("r", true, { cmd: scheduledReviewCmd(COMMIT) })) })] }, { ...BASE, landDirect: lands(WITNESSED) }, [measured, B("land")]],
  ["before: the scheduled review cleared another commit, or said no", { rules: { ci: 1, minutes: 120 }, cards: [
    wanted({ land_intent: "auto", checks_json: bar(row("r", true, { cmd: scheduledReviewCmd(OTHER) }), row("r", false, { cmd: scheduledReviewCmd(COMMIT) })) }), wanted({ id: ID2, land_intent: "auto", checks_json: null })] },
    BASE, [B("measure", { tasks: [ID, ID2] }), B("land"), B("land", { task: ID2 })]],
  ["before: a person's land is not gated by the review", { rules: { ci: 1, minutes: 120 }, cards: [wanted()] }, { ...BASE, landDirect: lands(WITNESSED) }, [measured, B("land")]],
  ["before: an automatic land when the rules cannot be read", { rules: { ci: 1, minutes: 120, paths: "{broken" }, cards: [wanted({ land_intent: "auto" })] }, { ...BASE, landDirect: lands(WITNESSED) }, [measured, B("land")]],
  ...[0, 2, 3, 4].map((n): Scenario => [`before: red after ${n} rounds`, { rules: BEFORE, cards: [wanted({ comments: rounds(n) })] }, BASE, [measured, B("bounce", { why: `first line ${"x".repeat(300)}\nsecond` }), B("land")]]),
  ["before: red, rounds spent, the reviewer owns the CI", { rules: { ci: 1, covers: ["ci"] }, cards: [wanted({ comments: rounds(3) })] }, BASE, [B("bounce", { why: "log" })]],
  ["before: hooks on a card that is gone", { rules: BEFORE, cards: [] }, BASE, [B("bounce", { why: "log" }), B("giveUp", { why: "x" }), B("dropped"), B("stillWanted"), B("solo"), B("land")]],
  ["before: red on a card not in review", { rules: BEFORE, cards: [wanted({ status: "in_progress" })] }, BASE, [B("bounce", { why: "log" })]],
  ["before: give up", { rules: BEFORE, cards: [wanted()] }, BASE, [B("giveUp", { why: `silent ${"è🚀".repeat(120)}\nsecond line` })]],
  ["before: dropped with a question", { rules: BEFORE, cards: [wanted({ human_ask: `  decide ${"y".repeat(400)} ` })] }, BASE, [B("dropped"), B("dropped")]],
  ["before: dropped without a question", { rules: BEFORE, cards: [wanted({ archived: 1 })] }, BASE, [B("dropped")]],
  ["before: the news keep one slot", { rules: BEFORE, cards: [wanted()] }, BASE, [B("note", { why: "CI non misurata: a" }), B("note", { why: "CI rossa su x" }), B("note", { why: "CI verde su y" }), B("note", { why: "other" })]],
  ["before: merged already through its pull request", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landedByPr: true, landDirect: lands(WITNESSED) }, [B("alreadyMerged"), B("land"), B("alreadyMerged", { task: "nobody" })]],
  ["before: not merged, or a door that is not there", { rules: BEFORE, cards: [wanted()] }, { ...BASE, landedByPr: false }, [B("alreadyMerged"), B("land"), B("viaMergeQueue")]],
  ...(["on", "off", "unknown"] as const).map((mergeQueue): Scenario => [`before: merge queue ${mergeQueue}`, { rules: BEFORE, cards: [wanted(), wanted({ id: ID2, delivery_commit: null })] },
    { ...BASE, mergeQueue, landDirect: lands(WITNESSED) }, [B("viaMergeQueue"), B("viaMergeQueue", { task: ID2 }), B("land"), B("alreadyMerged")]]),
  ["before: still wanted, solo", { rules: BEFORE, cards: [wanted(), wanted({ id: "asked", human_ask: "x" }), wanted({ id: "red", checks_state: "fail" }), wanted({ id: "running", checks_state: "running" }), wanted({ id: "unmeasured", checks_state: null, checks_commit: null }),
    wanted({ id: "landed", landing_state: "landed", landing_witnessed: 1 }), wanted({ id: "deduced", landing_state: "landed" }), wanted({ id: "live" }), wanted({ id: "archived", archived: 1 }), wanted({ id: "stale", checks_commit: OTHER }), card({ id: "undecided" }), wanted({ id: "todo", status: "todo" })] },
    { ...BASE, live: ["live"] }, [ID, "asked", "red", "running", "unmeasured", "landed", "deduced", "live", "archived", "stale", "undecided", "todo", "nobody"].flatMap((task) => [B("stillWanted", { task }), B("solo", { task })])],
];

const uiRun = (files: Record<string, string>): NonNullable<Script["run"]> => (argv) => {
  if (argv[0] === "git") return { code: 0, out: "client/src/components/Board/Card.tsx\n" };
  if (argv[2] === "list") return { code: 0, out: "42\n" };
  return argv.includes("e2e-screens") ? artifact(argv, files) : { code: 1, out: "no artifact" };
};
const GREEN: Scenario[] = [
  ["green: the pictures land on the card", { rules: BEFORE, cards: [wanted()] }, { ...BASE, run: uiRun({ "e2e-screens/board-card/a-1440.png": "one", "e2e-screens/z.webm": "two" }) }, [B("onGreen")]],
  ["green: no picture of the touched part", { rules: BEFORE, cards: [wanted()] }, { ...BASE, run: uiRun({ "e2e-screens/other.png": "one" }) }, [B("onGreen")]],
  ["green: no picture at all", { rules: BEFORE, cards: [wanted()] }, { ...BASE, run: uiRun({}) }, [B("onGreen"), hook("after", "onGreen", ID)]],
  ["green: no repository", { rules: BEFORE, cards: [wanted()] }, { ...BASE, repo: null }, [B("onGreen")]],
];

const A = (name: string, more: object = {}): Step => hook("after", name, ID, more as Record<string, unknown>);
const pre = (mine: any, before: any, more: Partial<MainScript> = {}): Script => ({ ...BASE, main: { recent: commits(M1, M2), verdicts: { [M1]: mine, [M2]: before }, enters: { [COMMIT]: M1 }, ...more } });
const bounced = (name: string, script: Script, more: Partial<CardSeed> = {}): Scenario => [`after: red, ${name}`, { rules: AFTER, cards: [landed(more)] }, script, [A("bounce", { why: `unit-ci rosso ${"z".repeat(250)}\nlog` }), A("stillWanted")]];
const LANDS: Script = { ...BASE, landDirect: lands(WITNESSED), whenLanded: { settled: { outcome: "landed" } } };
const AFTER_RULE: Scenario[] = [
  ["after: lands at once, then the queue", { rules: AFTER, cards: [card()] }, LANDS, [on("landThenMeasure"), on("pending"), on("idleAfter")]],
  ["after: through the door of the phase", { rules: AFTER, cards: [card()] }, LANDS, [on("enter", { force: true })]],
  ["after: the automatic land", { rules: AFTER, cards: [card()] }, LANDS, [on("landThenMeasure", { recheck: true })]],
  ["after: a person's decision is kept", { rules: AFTER, cards: [wanted()] }, LANDS, [on("landThenMeasure", { recheck: true })]],
  ["after: a land with no ticket", { rules: AFTER, cards: [card()] }, { ...BASE, landDirect: () => null }, [on("enter"), on("landThenMeasure")]],
  ["after: on this machine's main only", { rules: AFTER, cards: [card()] }, { ...LANDS, landDirect: lands("landing_state = 'unpushed', landing_witnessed = 1") }, [on("landThenMeasure")]],
  ["after: the land refused", { rules: AFTER, cards: [card()] }, { ...LANDS, landDirect: lands("landing_state = 'landed'") }, [on("landThenMeasure")]],
  ["after: a witness of something else", { rules: AFTER, cards: [card()] }, { ...LANDS, landDirect: lands("landing_state = 'unlanded', landing_witnessed = 1") }, [on("landThenMeasure")]],
  ["after: the land fails", { rules: AFTER, cards: [card()] }, { ...LANDS, whenLanded: "throw" }, [on("landThenMeasure")]],
  ["after: no repository to keep", { rules: AFTER, cards: [card()] }, { ...LANDS, repo: "throw" }, [on("landThenMeasure")]],
  ["after: cards it does not take", { rules: AFTER, cards: [card({ status: "todo" }), card({ id: ID2, delivery_branch: null }), card({ id: ID3, landing_state: "landed", landing_witnessed: 1 })] }, LANDS,
    [on("landThenMeasure"), on("landThenMeasure", { task: ID2 }), on("landThenMeasure", { task: ID3 }), on("landThenMeasure", { task: "nobody" })]],
  ["after: measure on the kept repository", { rules: AFTER, cards: [landed()] }, BASE, [A("measure", { tasks: [ID] })]],
  ["after: measure without a kept repository", { rules: AFTER, cards: [landed({ ci_after: mark({ repo: null }) }), landed({ id: ID2, ci_after: null }), landed({ id: ID3, ci_after: "{broken" })] }, BASE, [A("measure", { tasks: [ID2, ID, ID3] }), A("measure", { tasks: [ID2] })]],
  ["after: green", { rules: AFTER, cards: [landed()] }, BASE, [A("stillWanted"), A("land"), A("stillWanted"), A("land", { task: "nobody" })]],
  ["after: no verdict, a person is asked", { rules: AFTER, cards: [landed()] }, BASE, [A("giveUp", { why: `silent ${"w".repeat(300)}\nx` }), A("giveUp", { task: "nobody", why: "x" })]],
  ["after: the board's own fault", { rules: AFTER, cards: [landed()] }, BASE, [A("note", { why: "CI non misurata: push" }), A("abandon", { why: `push failed\n${"v".repeat(300)}` })]],
  ["after: still wanted", { rules: AFTER, cards: [landed({ archived: 1 }), landed({ id: ID2, ci_after: null }), landed({ id: ID3, ci_after: mark({ settled: "bounced" }) }), landed({ id: "empty", ci_after: mark({ settled: "" }) })] }, BASE,
    [ID, ID2, ID3, "empty", "nobody"].map((task) => A("stillWanted", { task }))],
  ["after: hooks it does not have", { rules: AFTER, cards: [landed()] }, BASE, [A("solo"), A("dropped"), A("alreadyMerged"), A("viaMergeQueue")]],
  bounced("no port of main", BASE),
  bounced("an automatic decision", BASE, { ci_after: mark({ who: "auto" }) }),
  bounced("nobody decided", BASE, { ci_after: mark({ who: null }) }),
  bounced("no mark", BASE, { ci_after: null }),
  bounced("no dispatcher", { repo: "/repo" }),
  bounced("two rounds behind", BASE, { comments: rounds(2) }),
  bounced("rounds spent", BASE, { comments: rounds(3) }),
  bounced("a card that is gone", pre(fail(["unit"]), fail(["unit"])), { id: ID2 }),
  bounced("the same job before", pre(fail(["unit"]), fail(["gates", "unit"]))),
  bounced("another job before", pre(fail(["unit"]), fail(["gates"]))),
  bounced("the same tests before", pre(fail(["unit"], { failedTests: ["a"] }), fail(["unit"], { failedTests: ["a", "b"] }))),
  bounced("another test before", pre(fail(["unit"], { failedTests: ["a", "c"] }), fail(["unit"], { failedTests: ["a"] }))),
  bounced("tests named on one side only", pre(fail(["unit"], { failedTests: ["a"] }), fail(["unit"]))),
  bounced("empty lists of tests", pre(fail(["unit"], { failedTests: [] }), fail(["unit"], { failedTests: [] }))),
  bounced("green before", pre(fail(["unit"]), { state: "pass" })),
  bounced("the push itself is green", pre({ state: "pass" }, fail(["unit"]))),
  bounced("the first push of the window", pre(fail(["unit"]), fail(["unit"]), { enters: { [COMMIT]: M2 } })),
  bounced("a push out of the window", pre(fail(["unit"]), fail(["unit"]), { enters: {} })),
  bounced("a place git cannot tell", pre(fail(["unit"]), fail(["unit"]), { enters: { [COMMIT]: "throw" } })),
  bounced("a verdict that fails", pre("throw", fail(["unit"]))),
  bounced("a verdict before that fails", pre(fail(["unit"]), "throw")),
  bounced("no commits of main", pre(fail(["unit"]), fail(["unit"]), { recent: [] })),
  bounced("commits of main that fail", pre(fail(["unit"]), fail(["unit"]), { recent: "throw" })),
  bounced("a port that fails", { ...BASE, main: "throw" }),
  bounced("the delivery commit when there is no mark", pre(fail(["unit"]), fail(["unit"])), { ci_after: null }),
];

const split = (name: string, main: Script["main"], marks: Array<string | null> = [COMMIT, OTHER]): Scenario => [
  `bisect: ${name}`, { rules: AFTER, cards: marks.map((c, i) => landed({ id: [ID, ID2][i]!, ci_after: c === null ? null : mark({ commit: c }) })) }, { ...BASE, main }, [A("bisect", { tasks: [ID, ID2] })]];
const two = (v1: any, v2: any, more: Partial<MainScript> = {}): MainScript => ({ recent: commits(M1, M2), verdicts: { [M1]: v1, [M2]: v2 }, enters: { [COMMIT]: M1, [OTHER]: M2 }, ...more });
const BISECT: Scenario[] = [
  split("the oldest red is the culprit", two(fail(["unit"]), fail(["unit", "gates"]))),
  split("the second broke it", two(fail(["unit"]), { state: "pass" })),
  split("no job and no url", two(fail([], { url: null }), { state: "pass" })),
  split("everything green", two({ state: "pass" }, { state: "pass" })),
  split("a verdict not in yet", two(fail(["unit"]), { state: "pending" })),
  split("a push without a run", two(fail(["unit"]), { state: "none" })),
  split("a verdict that fails", two(fail(["unit"]), "throw")),
  split("a card out of the window", two(fail(["unit"]), fail(["unit"]), { enters: { [COMMIT]: M1 } })),
  split("a card without a mark", two(fail(["unit"]), fail(["unit"])), [COMMIT, null]),
  split("a mark without a commit", two(fail(["unit"]), fail(["unit"])), [COMMIT, ""]),
  split("no commits", two(fail(["unit"]), fail(["unit"]), { recent: [] })),
  split("commits that fail", two(fail(["unit"]), fail(["unit"]), { recent: "throw" })),
  split("both in one push", two(fail(["unit"]), fail(["unit"]), { enters: { [COMMIT]: M1, [OTHER]: M1 } })),
  split("no port", null),
  split("no door", undefined),
];

const RESUME: Scenario[] = [
  ["resume: the queue after a restart", { rules: BEFORE, cards: [wanted(), wanted({ id: ID2, land_intent: "auto" }), wanted({ id: ID3, land_intent_commit: OTHER, checks_commit: OTHER })] }, BASE, [on("resumeCiQueue")]],
  ["resume: cards that stay where they are", { rules: BEFORE, boards: { p1: {}, p2: { merge: false } }, cards: [wanted({ id: "queued" }), wanted({ id: "no-commit", delivery_commit: null }), wanted({ id: "asked", human_ask: "x" }), wanted({ id: "live" }),
    wanted({ id: "off", project: "p2" }), wanted({ id: "archived", archived: 1 }), wanted({ id: "todo", status: "todo" }), wanted({ id: "plain", stage: null }), wanted({ id: "waiting" }), wanted({ id: "landing" }), wanted({ id: "settled" })] },
    { ...BASE, live: ["live"], pending: { before: { p1: ["queued"] } }, landStatus: { waiting: { phase: "settled", outcome: "waiting" }, landing: { phase: "running" }, settled: { phase: "settled", outcome: "failed" } } }, [on("resumeCiQueue")]],
  ["resume: a red goes back to its agent", { rules: BEFORE, cards: [wanted({ checks_state: "fail", checks_json: bar(row("unit-ci", false)) })] }, BASE, [on("resumeCiQueue"), on("resumeCiQueue")]],
  ["resume: a red that waits for main", { rules: BEFORE, cards: [wanted({ checks_state: "fail", checks_json: bar(row("unit-ci", false)) })] }, { ...BASE, main: mainRed(["unit"]) }, [on("resumeCiQueue")]],
  ["resume: already on main", { rules: BEFORE, cards: [wanted({ landing_state: "landed", landing_witnessed: 1 })] }, BASE, [on("resumeCiQueue")]],
  ["resume: the automatic land fails", { rules: BEFORE, cards: [wanted({ land_intent: "auto" })] }, { ...BASE, autoLandFails: true }, [on("resumeCiQueue"), on("sweep")]],
  ["resume: the measures after a land", { rules: AFTER, cards: [landed(), landed({ id: ID2, ci_after: mark({ settled: "green" }) }), landed({ id: ID3, archived: 1 })] }, BASE, [on("resumeAfterMeasures")]],
  ["resume: the marks of a board that turned the CI off", { rules: { ci: 0 }, cards: [landed()] }, BASE, [on("resumeAfterMeasures"), on("resumeAfterMeasures")]],
  ["resume: the marks under the before rule", { rules: BEFORE, cards: [landed()] }, BASE, [on("resumeAfterMeasures")]],
];

const Q = (n: number, more: object = {}) => JSON.stringify({ entries: Array.from({ length: n }, (_, i) => ({ id: `tests/unit/q${i}.test.ts`, cause: i % 2 ? "flaky" : "intermittent", since: AT(60 * 24 * (3 + i)), sha: M1, run: i % 3 ? "https://run/1" : null, log: " boom\nbang ", greens: 0, owner: i % 2 ? "@a" : null, ...more })) });
const redMain = (more: Partial<MainScript> = {}): Script => ({ ...BASE, main: { recent: commits(M1, M2), verdicts: { [M1]: fail(["gates", "unit"]) }, ...more } });
const watched = (name: string, seed: Seed, script: Script, steps: Step[] = [on("watchMain")]): Scenario => [`watch: ${name}`, seed, script, steps];
const GREEN_MAIN = { verdicts: { [M1]: { state: "pass" } } };
const FORGET_KEYS = change("UPDATE tasks SET claude_task_id = 'older' WHERE claude_task_id IS NOT NULL");
/** One red of the merge queue, seen again by two independent groups half an hour ago. */
const HOURS_AGO = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const queueState = (since: number) => {
  const group = (id: string, pr: number) => ({ id, pr, at: HOURS_AGO(0.5), members: [pr], commits: [`c${pr}`], reds: [{ test: "t/a.test.ts" }], reached: [], own: [] });
  return JSON.stringify({ entries: [], queue: [{ id: "t/a.test.ts", since: HOURS_AGO(since), url: "u", log: "L", prs: [1, 2], runners: ["r"], onlyOn: null }], queueRuns: [group("1", 1), group("2", 2)] });
};
const closeRepair = (hoursAgo: number) => change(`UPDATE tasks SET status = 'done', completed_at = '${HOURS_AGO(hoursAgo)}' WHERE claude_task_id LIKE 'ci-queue-red:%'`);
const repairs = (...statuses: string[]): Step => (side: Side) => {
  const found = side.db.query("SELECT status FROM tasks WHERE claude_task_id LIKE 'ci-queue-red%' ORDER BY rowid").all() as Array<{ status: string }>;
  expect(found.map((t) => (t.status === "done" ? "done" : "open"))).toEqual(statuses);
};
const WATCH: Scenario[] = [
  watched("queue red: a closed repair stays closed, and reopens once when the red comes back", { rules: AFTER, cards: [card()] }, redMain({ ...GREEN_MAIN, quarantine: queueState(3) }),
    [on("watchMain"), repairs("open"), closeRepair(0.1), on("watchMain"), on("watchMain"), repairs("done"), closeRepair(2), on("watchMain"), repairs("open"), on("watchMain"), repairs("open")]),
  watched("queue red: past the cap one card says so", { rules: AFTER, cards: [card()] }, redMain({ ...GREEN_MAIN, quarantine: queueState(7) }), [on("watchMain"), on("watchMain"), repairs("open", "open")]),
  watched("a red nobody owns opens one card", { rules: AFTER, cards: [card()] }, redMain(), [on("watchMain"), on("watchMain"), change("UPDATE tasks SET archived = 1 WHERE created_by = 'cron:main-ci'"), on("watchMain")]),
  watched("another red with the card still open is a comment", { rules: AFTER, cards: [card()] }, redMain(), [on("watchMain"), FORGET_KEYS, on("watchMain")]),
  watched("without a dispatcher", { rules: AFTER, cards: [card()] }, { ...redMain(), dispatcher: false }),
  watched("green", { rules: AFTER, cards: [card()] }, redMain(GREEN_MAIN)),
  watched("pending", { rules: AFTER, cards: [card()] }, redMain({ verdicts: { [M1]: { state: "pending" } } })),
  watched("no run, old", { rules: AFTER, cards: [card()] }, redMain({ verdicts: { [M1]: { state: "none" }, [M2]: fail([], { url: null }) } })),
  watched("no run, young", { rules: AFTER, cards: [card()] }, redMain({ recent: [{ sha: M1, subject: "young", at: NOW_S - 30 }], verdicts: {} })),
  watched("no commits", { rules: AFTER, cards: [card()] }, redMain({ recent: [] })),
  watched("before rule", { rules: BEFORE, cards: [card()] }, redMain()),
  watched("no rules row", { cards: [card()] }, redMain()),
  watched("turned off", { rules: { ci: 0 }, cards: [card()] }, redMain()),
  watched("no CI rows", { rules: AFTER, boards: { p1: { ci: false } }, cards: [card()] }, redMain()),
  watched("rules that cannot be read", { rules: { ci: 2, paths: "{broken" }, cards: [card()] }, redMain()),
  watched("no port", { rules: AFTER, cards: [card()] }, { ...BASE, main: null }),
  watched("a port that fails", { rules: AFTER, cards: [card()] }, { ...BASE, main: "throw" }),
  watched("no door", { rules: AFTER, cards: [card()] }, BASE, [on("watchMain"), on("watchMainAll")]),
  watched("commits that fail", { rules: AFTER, cards: [card()] }, redMain({ recent: "throw" }), [on("watchMain"), on("watchMainAll")]),
  ...([["pending", {}, true], ["bounced", { settled: "bounced" }, true], ["green", { settled: "green" }, true], ["asked", { settled: "asked" }, true], ["faulted", { settled: "faulted" }, true], ["too old", { at: AT(60 * 49) }, true], ["a time that cannot be read", { at: "soon" }, true],
    ["without a commit", { commit: "" }, true], ["for another push", {}, false]] as Array<[string, object, boolean]>).map(([name, more, enters]) =>
    watched(`owned by a mark, ${name}`, { rules: AFTER, cards: [landed({ ci_after: mark(more) })] }, redMain({ enters: enters ? { [COMMIT]: M1 } : {} }))),
  watched("a mark that is not JSON, one git cannot place", { rules: AFTER, cards: [landed({ ci_after: "{broken" }), landed({ id: ID2 })] }, redMain({ enters: { [COMMIT]: "throw" } })),
  watched("quarantine: one card per entry, once", { rules: AFTER, cards: [card()] }, redMain({ ...GREEN_MAIN, quarantine: Q(3) }), [on("watchMain"), on("watchMain")]),
  watched("quarantine: over the cap", { rules: AFTER, cards: [card()] }, redMain({ ...GREEN_MAIN, quarantine: Q(14) })),
  watched("quarantine: folded into a twin", { rules: AFTER, cards: [card()] }, redMain({ ...GREEN_MAIN, quarantine: Q(1) }), [on("watchMain"), FORGET_KEYS, on("watchMain")]),
  watched("quarantine: none", { rules: AFTER, cards: [card()] }, redMain({ quarantine: null })),
  watched("quarantine: unreadable", { rules: AFTER, cards: [card()] }, redMain({ quarantine: "{broken" })),
  watched("quarantine: a read that fails does not stop the watch", { rules: AFTER, cards: [card()] }, redMain({ quarantine: "throw" })),
  watched("quarantine: a broken entry opens nothing", { rules: AFTER, cards: [card()] }, redMain({ quarantine: Q(2, { since: "soon" }) })),
  watched("every project", { rules: AFTER, boards: { p1: {}, p2: {}, p3: { ci: false } }, cards: [card(), card({ id: ID2, project: "p2" }), card({ id: ID3, project: "p3" }), card({ id: "gone", project: "p4", archived: 1 })] }, redMain(), [on("watchMainAll"), on("watchMainAll")]),
];

const at = (minutes: number) => ({ now: Date.now() + minutes * 60_000 + 30_000 });
const stalled = (more: Partial<CardSeed> = {}) => wanted({ land_intent_at: AT(0), ...more });
const STALL_ASK = "Fase CI ferma da 61 min (oltre 60): non è più in coda sul server"; // allow-italian: server wording
const STALLED: Scenario[] = [
  ["stalled: raised once past the hour", { rules: BEFORE, cards: [stalled({ comments: [{ author: "system", content: "Fase CI:  la   misuro\nsecond", at: AT(0) }] })] }, { ...BASE, pending: { before: { p1: [ID] } } }, [on("raise", at(30)), on("raise", at(90)), on("raise", at(90))]],
  ["stalled: out of the queue, a long last word", { rules: BEFORE, cards: [stalled({ comments: [{ author: "agent", content: "k".repeat(500), at: AT(0) }] }), stalled({ id: ID2, project: "p2" })], boards: { p1: {}, p2: {} } }, { ...BASE, pending: { before: { p1: [ID2], p2: [ID2] } } }, [on("raise", at(75))]],
  ["stalled: cards it does not look at", { rules: BEFORE, cards: [stalled({ human_ask: "x" }), stalled({ id: ID2, stage: null }), stalled({ id: ID3, land_intent: null }), stalled({ id: "archived", archived: 1 }), stalled({ id: "no-time", land_intent_at: null })] }, BASE, [on("raise", at(90))]],
  ["stalled: GitHub's merge queue holds it", { rules: BEFORE, cards: [stalled()] }, { ...BASE, github: "queued" }, [on("raise", at(90))]],
  ["stalled: GitHub does not answer", { rules: BEFORE, cards: [stalled(), stalled({ id: ID2, human_ask: STALL_ASK })] }, { ...BASE, github: "unknown" }, [on("raise", at(90))]],
  ["stalled: the question comes down once queued", { rules: BEFORE, cards: [stalled({ human_ask: STALL_ASK }), stalled({ id: ID2, stage: null, human_ask: STALL_ASK }), stalled({ id: ID3, human_ask: "which one?" })] }, { ...BASE, github: "queued" }, [on("raise", at(90))]],
  ["stalled: the question stays out of the queue", { rules: BEFORE, cards: [stalled({ human_ask: STALL_ASK })] }, { ...BASE, github: "out" }, [on("raise", at(90))]],
  ["sweep: everything at once", { rules: BEFORE, cards: [wanted({ land_intent_at: AT(90) }), landed({ id: ID2 }), redCard({ id: ID3, land_intent: "human", land_intent_at: AT(90), stage: "ci" })] }, redMain({ quarantine: Q(1) }), [on("sweep"), on("sweep")]],
  ["sweep: under the after rule", { rules: AFTER, cards: [landed(), wanted({ id: ID2, land_intent_at: AT(90) })] }, redMain(), [on("sweep")]],
];

/** A write the database refuses, by what it writes. */
const REFUSALS: Record<string, string> = {
  "back in the queue": "BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'todo'",
  "back at work": "BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'in_progress'",
  "back in review": "BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'review' AND OLD.status <> 'review'",
  "closed": "BEFORE UPDATE OF status ON tasks WHEN NEW.status = 'done'",
  "a question": "BEFORE UPDATE OF human_ask ON tasks WHEN NEW.human_ask IS NOT NULL AND NEW.human_ask IS NOT OLD.human_ask",
  "a decision": "BEFORE UPDATE OF land_intent ON tasks",
  "no decision": "BEFORE UPDATE OF land_intent ON tasks WHEN NEW.land_intent IS NULL",
  "a comment": "BEFORE INSERT ON task_comments WHEN NEW.kind <> 'status'",
  "a mark": "BEFORE UPDATE OF ci_after ON tasks",
  "the stage": "BEFORE UPDATE OF stage ON tasks",
  "a wait": "BEFORE UPDATE OF wait_reason ON tasks",
  "a new card": "BEFORE INSERT ON tasks",
};
const refuse = (what: string) => change(`CREATE TRIGGER refused ${REFUSALS[what]} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
const FAILURES: Scenario[] = Object.keys(REFUSALS).flatMap((what): Scenario[] => [
  [`refused: ${what}, before rule`, { rules: BEFORE, cards: [
    card(), wanted({ id: "back", landing_state: "landed", landing_witnessed: 1 }), wanted({ id: "touched", land_intent_commit: OTHER }), wanted({ id: "stale", land_intent_commit: OTHER, checks_commit: OTHER }), redCard({ id: "red" }), redCard({ id: "spent", comments: rounds(3) }),
    wanted({ id: "over", comments: rounds(3) }), wanted({ id: "out" }), wanted({ id: "given" }), wanted({ id: "land" }), wanted({ id: "spoke", comments: [{ author: "user", content: "wait", at: AT(1) }] })] },
    { ...BASE, between: ["client/src/A.tsx"], landDirect: lands(WITNESSED) },
    [B("measure", { tasks: ["land", "spoke"] }), refuse(what), on("enter"), ...["back", "touched", "stale"].map((task) => on("return", { task })), ...["red", "spent"].map((task) => on("bounceRed", { task })), on("bounceWithReason", { task: "out", why: "x", as: "no-outcome" }),
      B("bounce", { task: "over", why: "log" }), B("dropped", { task: "out" }), B("giveUp", { task: "given", why: "x" }), B("land", { task: "land" }), B("land", { task: "spoke" }), B("note", { why: "CI verde su x" }), on("raise", at(90)), on("resumeCiQueue")]],
  [`refused: ${what}, scheduled review`, { rules: { ci: 1, minutes: 120 }, cards: [wanted({ land_intent: "auto" })] }, BASE, [measured, refuse(what), B("land")]],
  [`refused: ${what}, inherited red`, { rules: BEFORE, cards: [redCard(), redCard({ id: ID2, wait_reason: `${INHERITED_RED_WAIT}gates-ci` })] }, { ...BASE, main: mainRed(["unit"]) }, [refuse(what), on("bounceRed"), on("bounceRed", { task: ID2 }), on("resumeCiQueue")]],
  [`refused: ${what}, after rule`, { rules: AFTER, cards: [landed(), landed({ id: "spent", comments: rounds(3) }), landed({ id: "silent" }), landed({ id: "green" }), landed({ id: "faulted" }), card({ id: "new" })] }, LANDS,
    [refuse(what), A("bounce", { why: "log" }), A("bounce", { task: "spent", why: "log" }), A("giveUp", { task: "silent", why: "x" }), A("land", { task: "green" }), A("abandon", { task: "faulted", why: "x" }), on("landThenMeasure", { task: "new" }), on("resumeAfterMeasures")]],
  [`refused: ${what}, preexisting red`, { rules: AFTER, cards: [landed()] }, pre(fail(["unit"]), fail(["unit"])), [refuse(what), A("bounce", { why: "log" })]],
  [`refused: ${what}, watch of main`, { rules: AFTER, cards: [card()] }, redMain({ quarantine: Q(1) }), [refuse(what), on("watchMain"), on("watchMainAll"), on("sweep")]],
]);

/** Runs a scenario and says where the two sides differ. */
async function compare(tally: Tally, name: string, seed: Seed, script: Script, steps: Step[]) {
  const { ts, rust } = await bothSides(driver, seed, script, steps);
  const input = { seed, script: Object.fromEntries(Object.entries(script).map(([k, v]) => [k, typeof v === "function" ? "(function)" : v])), steps: steps.map((s) => (typeof s === "function" ? "(change)" : s)) };
  const calls = steps.filter((s) => typeof s !== "function") as Array<{ op: string; hook?: string }>;
  // Every step answered, on both sides: an empty list would agree with an empty list.
  tally.check(`${name}: steps answered`, input, [calls.length, calls.length], [ts.results.length, rust.results.length]);
  calls.forEach((s, i) => tally.check(`${name}: ${s.op} ${s.hook ?? ""}`, input, ts.results[i], rust.results[i]));
  for (const part of ["log", "resumed", "spawned"] as const) tally.check(`${name}: ${part}`, input, ts[part], rust[part]);
  for (const table of ["tasks", "comments", "path", "approvals"] as const) {
    tally.check(`${name}: ${table}`, input, ts.rows[table].length, rust.rows[table].length);
    ts.rows[table].forEach((t: any, i: number) => {
      const r: any = rust.rows[table][i] ?? {};
      for (const column of Object.keys(t)) tally.check(`${name}: ${table}.${column}`, input, t[column], r[column]);
    });
  }
}

for (const [block, scenarios] of Object.entries({ mode: MODES, enter: ENTER, return: RETURN, bounce: BOUNCE, inherited: INHERITED, "before queue": LAND, pictures: GREEN, "after rule": AFTER_RULE, bisect: BISECT, resume: RESUME, "watch of main": WATCH, stalled: STALLED, "refused writes": FAILURES })) {
  describe(`phase, ${block}`, () => {
    for (const [name, seed, script, steps] of scenarios) {
      test(name, async () => {
        const tally = new Tally();
        await compare(tally, name, seed, script, steps);
        count(`phase scenarios, ${block}`);
        expect(tally.report()).toEqual(clean);
      }, 60_000);
    }
  });
}

describe("phase, claims about main", () => {
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  const add = (dir: string, name: string) => { writeFileSync(join(dir, name), name); git(dir, "add", name); git(dir, "commit", "-q", "-m", name); return git(dir, "rev-parse", "HEAD"); };
  test("deliveries that say the work is on main, over a real repository", async () => {
    const dir = scratch("claims");
    git(dir, "init", "-q", "--bare", "-b", "main", join(dir, "remote"));
    const mine = join(dir, "mine");
    git(dir, "clone", "-q", join(dir, "remote"), mine);
    git(mine, "checkout", "-q", "-B", "main");
    const base = add(mine, "base.txt");
    git(mine, "push", "-q", "origin", "main");
    add(mine, "fix.txt");
    const tip = add(mine, "fix2.txt");
    const words = [
      `nessun commit nuovo, già su main ${tip.slice(0, 8)}, si chiude senza land`, `già su main ${base.slice(0, 8)}, nessun commit nuovo`, "No new commits, closing without landing: nothing to land.", "done, tested",
      `already on main ${"0123abcd".repeat(5)}. And ${tip.slice(0, 7)} is already in main!`,
    ];
    const tally = new Tally();
    for (const content of words) {
      for (const [commit, repo] of [[tip, mine], [base, mine], [null, mine], [tip, join(dir, "nowhere")], [tip, null], ["f".repeat(40), mine]] as const) {
        const seed: Seed = { rules: { ci: 0 }, cards: [card({ delivery_commit: commit, checks_commit: commit, comments: [{ author: "agent", content }, { author: "user", content: "già su main" }] })] };
        await compare(tally, "claims", seed, { ...BASE, repo }, [on("afterDelivery")]);
        count("phase scenarios, claims about main");
      }
    }
    await compare(tally, "claims, no agent", { rules: { ci: 0 }, cards: [card({ comments: [] })] }, { ...BASE, repo: mine }, [on("afterDelivery")]);
    expect(tally.report()).toEqual(clean);
  }, 120_000);
});

describe("phase, generated", () => {
  test("400 seeded cards through their moves", async () => {
    const r = seeded(20261224);
    const tally = new Tally();
    const moves = 7;
    for (let i = 0; i < 400; i++) {
      const commit = r.pick([COMMIT, COMMIT, COMMIT, null, ""]);
      const checked = r.pick([commit, commit, OTHER, null]);
      const state = r.pick(["pass", "pass", "fail", "fail", "running", "unknown", null]);
      const intent = r.pick(["human", "human", "auto", null]);
      const names = ["unit-ci", "e2e-ci", "gates-ci", "realign", "gates:fast"];
      const rows = r.some(3, () => row(r.pick(names), state === "pass" || r.chance(0.3), r.chance(0.15) ? { notMeasured: true } : {}));
      if (r.chance(0.4)) rows.push(row("review", r.chance(0.8), { cmd: scheduledReviewCmd(r.pick([COMMIT, OTHER])) }));
      const said: Comment[] = [...rounds(r.pick([0, 0, 1, 2, 3, 4])), ...(r.chance(0.3) ? [{ author: "user", content: "a word", origin: r.pick([undefined, "api", "mcp", "interface"]), kind: r.pick(["comment", "comment", "status"]), at: AT(r.pick([5, 250, 299])) }] : [])];
      const seed: Seed = {
        rules: r.chance(0.05) ? undefined : { ci: r.pick([0, 1, 1, 1, 2, 2] as const), covers: r.chance(0.3) ? ["ci"] : null, minutes: r.pick([null, 0, 120, 120]), paths: r.chance(0.05) ? "{broken" : r.chance(0.3) ? JSON.stringify([{ pattern: "server/lib/**", why: "x" }]) : null },
        boards: {}, cards: [],
      };
      const shared: Partial<CardSeed> = {
        status: r.pick(["review", "review", "review", "review", "in_progress", "todo", "done", "backlog"]), stage: r.pick(["ci", "ci", null]), archived: r.chance(0.08) ? 1 : 0,
        delivery_branch: r.chance(0.92) ? "topics/x" : null, delivery_commit: commit, checks_state: state, checks_commit: checked, checks_json: r.chance(0.05) ? null : JSON.stringify(rows),
        land_intent: intent, land_intent_at: intent && r.chance(0.9) ? AT(100) : null, land_intent_commit: intent ? r.pick([commit, commit, OTHER, null]) : null,
        human_ask: r.pick([null, null, null, "", "  ", "which one?"]), landing_state: r.pick([null, null, "landed", "unlanded", "unpushed"]), landing_witnessed: r.int(2),
        assigned_topic_id: r.chance(0.3) ? "chat-1" : null, ci_after: r.chance(0.5) ? mark(r.pick<object>([{}, { settled: "green" }, { settled: "bounced" }, { who: "auto" }, { repo: null }])) : null,
        wait_reason: r.pick([null, null, null, `${INHERITED_RED_WAIT}unit-ci`, "a build"]), comments: said,
      };
      const ids = Array.from({ length: moves }, (_, n) => `${n}0000000-bbbb-4bbb-8bbb-${String(i).padStart(12, "0")}`);
      ids.forEach((id, n) => {
        const project = `m${n}`;
        seed.boards![project] = { merge: r.chance(0.92), ci: r.chance(0.95) };
        seed.cards.push({ id, project, ...shared });
        for (let o = r.pick([0, 0, 0, 1, 2]); o > 0; o--) seed.cards.push(sameRed(`${id}-o${o}`, { project, updated_at: AT(r.pick([10, 170, 190])), checks_json: bar(row("unit-ci", false)) }));
      });
      const outcome = r.pick([WITNESSED, "landing_state = 'landed', landing_witnessed = 1", "landing_state = 'landed'", "human_ask = 'Land fermo'", "status = 'in_progress'", "updated_at = updated_at"]);
      const script: Script = {
        repo: r.pick(["/repo", "/repo", "/repo", "/repo", null, "throw", undefined]), dispatcher: r.chance(0.85), live: r.chance(0.08) ? ids : [],
        landDirect: lands(outcome), whenLanded: r.pick<Script["whenLanded"]>([null, "throw", { settled: { outcome: "landed" } }, { settled: { outcome: "landed" } }, { settled: { outcome: "waiting" } }]),
        between: r.pick<Script["between"]>([undefined, null, "throw", [], ["server/a.ts"], ["server/lib/a.ts"], ["client/src/A.tsx", "server/a.ts"]]),
        main: r.pick<Script["main"]>([undefined, null, "throw", mainRed(["unit"]), mainRed(["gates"]), { recent: commits(M1), verdicts: { [M1]: { state: "pass" } } }, { recent: commits(M1, M2), verdicts: { [M1]: fail(["unit"]), [M2]: fail(["unit"]) }, enters: { [COMMIT]: M1 } }]),
      };
      const rule = r.pick(["before", "before", "after"] as const);
      const move = (n: number, op: string, more: object = {}): Step => ({ op, project: `m${n}`, task: ids[n], ...more });
      const queue = (n: number, name: string, more: object = {}): Step => move(n, "hook", { rule, hook: name, ...more });
      await compare(tally, "generated", seed, script, [
        move(0, "enter", { recheck: r.chance(0.4) }), move(1, "return"), move(2, "bounceRed"), queue(3, "stillWanted"), queue(3, "solo"),
        // Without the door of the repository the board has no phase: that measure has its own scenario.
        ...(r.chance(0.85) && (script.repo !== undefined || rule === "after") ? [queue(4, "measure", { tasks: [ids[4]] })] : []), queue(4, "land"), queue(5, "bounce", { why: "the log\nsecond" }), queue(6, r.pick(["dropped", "giveUp"]), { why: "silent" }),
        move(6, "return"), { op: "resumeCiQueue" }, { op: "resumeAfterMeasures" },
      ]);
      count("phase, generated combinations");
    }
    expect(tally.report()).toEqual(clean);
  }, 900_000);
});

// ── the watch of main ───────────────────────────────────────────────────────

const call = async (name: string, args: Record<string, unknown>, doors?: Parameters<typeof remoteOf>[0], event?: Parameters<typeof remoteOf>[1]): Promise<any> => {
  try { return await driver.call(name, args, remoteOf(doors ?? {}, event)); }
  catch (e) { return { threw: (e as Error).message }; }
};
const settledOf = async (run: () => unknown): Promise<any> => { try { return (await run()) ?? null; } catch (e) { return { threw: (e as Error).message }; } };
const ofResult = async (run: () => unknown) => { try { return { ok: true, value: (await run()) ?? null }; } catch (e) { return { ok: false, error: (e as Error).message }; } };

describe("watch of main", () => {
  test("failingTestNames: written cases and 600 generated reports", async () => {
    const tally = new Tally();
    const r = seeded(11);
    const pieces = ["<testsuite>", "</testsuite>", '<testcase classname="a.test.ts" name="x">', '<testcase name="only">', '<testcase name="b" classname="c d"/>', "<testcase/>", "<testcase>", "</testcase>", '<failure message="m"/>', "<failure>boom</failure>", "<error/>", "<errors/>", "<failures>",
      "\n", " ", 'text > "q"', '<testcase classname="" name="e">', '<testcase classname="è > x" name="a&gt;b">', "<testcases>", '<testcase\nname="multi\nline"\n>', "/>", ">", 'xname="z"', '<testcase data-name="d" name="r">', "\u2028", "é"];
    const cases = [
      "", `<testsuite><testcase classname="a.test.ts" name="passes"></testcase><testcase classname="a.test.ts" name="breaks"><failure message="boom"/></testcase>\n<testcase classname="b.test.ts" name="errors"><error message="boom"/></testcase></testsuite>`,
      `<testsuite><testcase classname="a" name="ok"/></testsuite>`, `<testcase classname="a" name="ok"/><testcase classname="b" name="bad"><failure/></testcase>`,
      ...Array.from({ length: 600 }, () => r.some(14, () => r.pick(pieces)).join("")),
    ];
    for (const xml of cases) tally.check("failingTestNames", xml, watch.failingTestNames(xml), await call("failingTestNames", { xml }));
    count("main-ci-watch, failingTestNames", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 120_000);

  test("watchMainCi, mainRedStop and describeMainRed: 500 generated mains", async () => {
    const tally = new Tally();
    const r = seeded(12);
    const now = 1_800_000_000_123;
    const urls = [null, "", "https://github.example/o/r/actions/runs/42", "https://ci/run/1", "https://x/runs/99/attempts/2", "/runs/", "/runs/٣"];
    for (let i = 0; i < 500; i++) {
      const recent = r.chance(0.03) ? "throw" as const : r.some(4, () => ({ sha: `${r.int(6)}${"a".repeat(r.pick([3, 39]))}`, subject: r.pick(["fix", "«è» 🚀", ""]), at: now / 1000 - r.pick([0, 59, 599, 600, 600.123, 601, 7200, -50]) }));
      const list = recent === "throw" ? [] : recent;
      const verdicts: Record<string, any> = Object.fromEntries(list.map((c) => [c.sha, r.chance(0.03) ? "throw" : { state: r.pick(["pass", "fail", "fail", "pending", "none", "none"]), failed: r.some(3, () => r.pick(["unit", "e2e (1)", "gates"])), url: r.pick(urls) }]));
      const owned = r.chance(0.3);
      const opens = r.pick<boolean | "throw">([true, false, "throw"]);
      const run = (seen: unknown[]) => {
        const port = {
          recent: async () => { if (recent === "throw") throw new Error("no commits"); return recent; },
          verdict: async (sha: string) => { seen.push(["verdict", sha]); const v = verdicts[sha]; if (v === "throw") throw new Error("no verdict"); return v; },
          entersAt: async () => false,
        };
        return { port, owned: async (sha: string) => { seen.push(["owned", sha]); return owned; }, open: (c: any, v: any) => { seen.push(["open", c, v]); if (opens === "throw") throw new Error("not opened"); return opens; } };
      };
      const doorsOf = (d: ReturnType<typeof run>) => ({ "main.recent": d.port.recent, "main.verdict": d.port.verdict, owned: d.owned, open: d.open });
      const [a, b, c, d]: [unknown[], unknown[], unknown[], unknown[]] = [[], [], [], []];
      const input = { recent, verdicts, owned, opens };
      const ts = await settledOf(() => watch.watchMainCi({ ...run(a), now: () => now }));
      tally.check("watchMainCi", input, [ts, a], [await call("watchMainCi", { now }, doorsOf(run(b))), b]);
      const stop = await settledOf(() => watch.mainRedStop(run(c).port, now));
      tally.check("mainRedStop", input, [stop, c], [await call("mainRedStop", { now }, doorsOf(run(d))), d]);
      for (const commit of list) {
        const verdict = verdicts[commit.sha];
        if (verdict === "throw") continue;
        tally.check("describeMainRed", { commit, verdict }, [watch.describeMainRed(commit, verdict), watch.mainRedTitle(commit.sha), watch.mainRedKey("p é", commit.sha)], await call("describeMainRed", { commit, verdict, project: "p é" }));
      }
    }
    count("main-ci-watch, watchMainCi / mainRedStop / describeMainRed", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 120_000);

  test("quarantineCards and alarms: written cases and 600 generated states", async () => {
    const tally = new Tally();
    const r = seeded(13);
    const now = Date.parse("2026-12-24T01:30:00.500Z");
    const since = () => r.pick(["2026-12-23T10:00:00.000Z", "2026-12-10T01:30:00.500Z", "2026-12-09T01:30:00.500Z", "2026-12-09T01:30:00.499Z", "2026-11-01", "2026-12-01T10:00:00+02:00", "2026-12-26T00:00:00Z"]);
    const entry = () => {
      const e: Record<string, unknown> = { id: r.pick(["tests/unit/a.test.ts", "gate:bundle", "x/y/", "è/ù.ts", ""]), cause: r.pick(["flaky", "intermittent"]), since: since(), sha: r.pick([M1, "abc"]), run: r.pick([null, "", "https://run/1"]), log: r.pick(["boom", " a\nb \u00a0", "", "```"]), greens: r.int(6), owner: r.pick([undefined, null, "@a", ""]) };
      if (r.chance(0.08)) delete e[r.pick(["id", "since", "log", "sha", "cause", "run"])];
      if (r.chance(0.02)) e.since = "soon";
      return e;
    };
    const states = [null, "", "{", "[]", "null", "1", '{"entries":{}}', '{"entries":[null,1,"x",{}]}', '{"entries":[]}', ...Array.from({ length: 600 }, () => JSON.stringify({ entries: r.some(r.chance(0.2) ? 14 : 3, entry), suspects: [], released: [] }))];
    const red = () => {
      const q: Record<string, unknown> = { id: r.pick(["scripts/a.test.ts", "x/y/", "è/ù.ts"]), since: since(), url: "https://run/2", log: r.pick(["boom", " a\nb ", ""]), prs: r.some(3, () => r.int(9000)), runners: r.some(2, () => r.pick(["mac-1", "GitHub Actions 3"])), onlyOn: r.pick([null, "self-hosted", "github-hosted", "pc"]) };
      if (r.chance(0.15)) delete q[r.pick(["id", "since", "log", "prs", "runners", "url", "onlyOn"])];
      return q;
    };
    states.push(...Array.from({ length: 400 }, () => JSON.stringify({ entries: r.some(2, entry), queue: r.some(3, red) })));
    // The words of a JavaScript exception are its own: both sides must refuse, not say it alike.
    const plain = (o: any) => (o.ok ? o : { ok: false });
    for (const state of states) {
      const ts = await ofResult(() => watch.quarantineCards("p1", state, new Date(now)));
      tally.check("quarantineCards", state, plain(ts), plain(await call("quarantineCards", { project: "p1", state, now })));
      tally.check("alarms", state, quarantine.alarms(quarantine.parseState(state), new Date(now)), await call("quarantineAlarms", { state, now }));
    }
    count("main-ci-watch, quarantine", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 120_000);

  test("the real port, with gh and git as scripts", async () => {
    const tally = new Tally();
    const run = (id: number, more: object = {}) => ({ id, path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", html_url: `https://github.com/o/r/actions/runs/${id}`, ...more });
    const JOBS = { jobs: [{ name: "unit", conclusion: "failure" }, { name: "e2e (1)", conclusion: "timed_out" }, { name: "ok", conclusion: "success" }, { conclusion: "failure" }, { name: "late", conclusion: null }] };
    const XML = `<testsuite><testcase classname="a.test.ts" name="breaks"><failure/></testcase><testcase name="ok"/></testsuite>`;
    let made = 0;
    type World = { runs?: unknown; jobs?: unknown; xml?: string | null; origin?: string; log?: string; logCode?: number; fetch?: number; ancestor?: Record<string, number>; state?: string | null; api?: number; etag?: boolean };
    const install = (w: World) => {
      made += 1;
      const file = (name: string, text: string) => { const path = join(tools.root, `reply-${made}-${name}`); writeFileSync(path, text); return path; };
      const http = (body: unknown) => `HTTP/2.0 200 OK\r\n${w.etag ? `ETag: W/"${made}"\r\n` : ""}\r\n${typeof body === "string" ? body : JSON.stringify(body)}`;
      const ancestor = Object.entries(w.ancestor ?? {}).map(([k, code]) => `*"--is-ancestor ${k}") exit ${code};;`).join("\n");
      tools.script(`case "$(basename "$0") $*" in
*"remote get-url origin") cat '${file("origin", w.origin ?? "git@github.com:o/r.git\n")}'; exit 0;;
*"If-None-Match"*) printf 'HTTP/2.0 304 Not Modified\\r\\n\\r\\n'; exit 1;;
*"/jobs?"*) cat '${file("jobs", http(w.jobs ?? JOBS))}'; exit 0;;
*"actions/runs?"*) cat '${file("runs", http(w.runs ?? { workflow_runs: [run(42)] }))}'; exit ${w.api ?? 0};;
*"run download"*) for last; do :; done; ${w.xml === null ? "exit 1" : w.xml === "" ? "exit 0" : `cp '${file("xml", w.xml ?? XML)}' "$last/bun-junit.xml"; exit 0`};;
*"fetch --quiet origin"*) exit ${w.fetch ?? 0};;
*"log --first-parent"*) cat '${file("log", w.log ?? `${M1}\t1800000000\tfix\ttabbed\n${M2}\tx\t\n${M3}\n`)}'; exit ${w.logCode ?? 0};;
*"show FETCH_HEAD:quarantine.json") ${w.state === null ? "exit 128" : `cat '${file("state", w.state ?? '{"entries":[]}\n')}'; exit 0`};;
${ancestor}
esac
exit 128
`);
    };
    const listed = (...runs: unknown[]): World => ({ runs: { workflow_runs: runs } });
    const V = [["verdict", M1]];
    const E = [["entersAt", COMMIT, M1]];
    const worlds: Array<[string, World, string[][]]> = [
      ["commits", {}, [["recent"]]], ["no commits", { log: "" }, [["recent"]]], ["log fails", { logCode: 1 }, [["recent"]]], ["fetch fails", { fetch: 1 }, [["recent"], ["quarantine"]]],
      ["strange times", { log: "a\t\tb\nc\t 12 \td\ne\t0x10\tf\ng\t1e3\th\n" }, [["recent"]]],
      ["red, with tests", {}, [["verdict", M1], ["verdict", M2]]], ["red, no report", { xml: null }, V], ["red, a report without its file", { xml: "" }, V], ["red, a report without reds", { xml: "<testsuite/>" }, V], ["red, jobs unreadable", { jobs: "nope" }, V], ["red, no jobs", { jobs: {} }, V],
      ["timed out", listed(run(1, { conclusion: "timed_out" })), V], ["green", listed(run(1, { conclusion: "success" })), V],
      ["cancelled", listed(run(1, { conclusion: "cancelled" })), V], ["skipped, no url", listed(run(1, { conclusion: "skipped", html_url: 5 })), V], ["running", listed(run(1, { status: "in_progress", conclusion: null })), V],
      ["the latest run speaks", listed(run(7, { conclusion: "success" }), run(9), run(8, { conclusion: "success" })), V], ["the same id twice", listed(run(7, { conclusion: "success" }), run(7)), V],
      ["other workflows", listed(run(7, { path: ".github/workflows/visual.yml" }), run(8, { path: ".github/workflows/ci.yml.bak" }), run(9, { path: null })), V], ["pinned", listed(run(7, { path: ".github/workflows/ci.yml@refs/heads/main" })), V],
      ["no runs", listed(), V], ["no list", { runs: {} }, V], ["null", { runs: "null" }, V], ["not JSON", { runs: "<html>" }, V], ["GitHub down", { api: 1 }, V], ["not a GitHub repository", { origin: "/srv/x.git\n" }, [["verdict", M1], ["verdict", M1]]],
      ["not modified", { etag: true }, [["verdict", M3], ["verdict", M3]]],
      ["came in with it", { ancestor: { [`${COMMIT} ${M1}`]: 0, [`${COMMIT} ${M1}^1`]: 1 } }, E], ["was there before", { ancestor: { [`${COMMIT} ${M1}`]: 0, [`${COMMIT} ${M1}^1`]: 0 } }, E],
      ["not in it", { ancestor: { [`${COMMIT} ${M1}`]: 1 } }, E], ["unknown commit", {}, E], ["no parent", { ancestor: { [`${COMMIT} ${M1}`]: 0 } }, E],
      ["quarantine", {}, [["quarantine"]]], ["no quarantine file", { state: null }, [["quarantine"]]],
    ];
    // Where a call runs and the download folder are each side's own; the environment and the words are not.
    const argvs = () => tools.calls().map((c) => c.filter((_, i) => i !== 1).map((a, i, all) => (all[i - 1] === "-D" ? "<dir>" : a)));
    for (const [name, w, calls] of worlds) {
      install(w);
      process.env.PATH = `${tools.bin}:${realPath}`;
      const port = watch.realMainCiPort(tools.work) as any;
      const ts: unknown[] = [];
      try { for (const [method, ...args] of calls) ts.push((await port[method!](...args)) ?? null); } finally { process.env.PATH = realPath; }
      const asked = argvs();
      tools.reset();
      const rust = await call("realMain", { cwd: tools.work, home: tools.root, calls });
      tally.check(`real port, ${name}: answers`, calls, ts, rust);
      tally.check(`real port, ${name}: calls`, calls, asked, argvs());
      count("main-ci-watch, real port");
    }
    expect(tally.report()).toEqual(clean);
  }, 300_000);
});

// ── the pictures of a card ──────────────────────────────────────────────────

describe("pictures of a card", () => {
  const NAMES = ["a.png", "B.PNG", "after-1440.png", "after-375.png", "clip.webm", "x.mp4", "p.jpg", "q.jpeg", "notes.txt", "r.json", ".png", "è.png", "Z-12.png", "board-card-1440.png", "sidebar-row-1440.png", "noext", "two.dots.png", "machine-health-checks-1440.png"];
  const FOLDERS = ["card-evidence-0", "card-evidence-3", "e2e-screens", "e2e-screens/visual-proof", "card-evidence-0/chat-row", "card-evidence-3/chat-row", "deep/er/est"];
  const TOUCHED = ["client/src/components/Board/Card.tsx", "client/src/components/Sidebar/Row.tsx", "client/src/components/Layout/PaneTabBar.tsx", "client/src/components/Chat/Message.tsx", "client/src/lib/x.ts", "client/src/a.test.ts", "client/src/components/Board/board.spec.tsx", "server/x.ts",
    "tests/e2e/machine-health-checks.spec.ts", "tests/e2e/sub/after.spec.mjs", "tests/e2e/.spec.ts", "tests/e2e/board-card.spec.tsx", "client/src/.hidden", "client/src/noext", "client/src/dir/trail.", "docs/a.md", "client/src/components/MachineHealthChecks.tsx"];
  const tree = (r: ReturnType<typeof seeded>, dir: string) => {
    for (let n = r.int(9); n > 0; n--) {
      const folder = join(dir, r.pick(["", ...FOLDERS]));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, r.pick(NAMES)), r.chance(0.12) ? "" : `file ${n}`);
    }
  };

  test("collectEvidenceFiles: 300 generated folders", async () => {
    const tally = new Tally();
    const r = seeded(21);
    for (let i = 0; i < 300; i++) {
      const dir = join(scratch("tree"), "t");
      if (!r.chance(0.03)) { mkdirSync(dir); tree(r, dir); }
      const limit = r.pick([undefined, 1, 3, 1000, 0]);
      tally.check("collectEvidenceFiles", { dir, limit }, cardEvidence.collectEvidenceFiles(dir, limit), await call("collectEvidence", { dir, limit }));
    }
    const big = scratch("big");
    writeFileSync(join(big, "max.png"), Buffer.alloc(cardEvidence.CARD_EVIDENCE_MAX_BYTES));
    writeFileSync(join(big, "over.png"), Buffer.alloc(cardEvidence.CARD_EVIDENCE_MAX_BYTES + 1));
    tally.check("collectEvidenceFiles, the largest file", big, cardEvidence.collectEvidenceFiles(big), await call("collectEvidence", { dir: big }));
    count("ci-card-evidence, collectEvidenceFiles", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 120_000);

  const FX = join(import.meta.dir, "../../../server/services/__fixtures__/card-evidence-run-50585238015");
  const lines = (name: string) => readFileSync(join(FX, name), "utf8").split("\n").filter(Boolean);

  test("pickEvidencePreview: written cases and 1500 generated choices", async () => {
    const tally = new Tally();
    const r = seeded(22);
    const pick = async (paths: string[], touched: string[], specs: Array<{ file: string; text: string; rank: number }> = []) =>
      tally.check("pickEvidencePreview", { paths, touched, specs }, cardEvidence.pickEvidencePreview(paths, touched, specs), await call("pickEvidence", { paths, touched, specs }, pictureDoors));
    const health = { file: "tests/e2e/machine-health-checks.spec.ts", text: "path: `test-results/visual-proof/machine-health-checks-${w}.png`", rank: 1 };
    await pick(["a/sidebar-row/after-1440.png", "a/board-card-stop/after-375.png", "a/board-card-stop/after-1440.png"], ["client/src/components/Board/Card.tsx"]);
    await pick(["x/visual-proof/machine-health-checks-1440.png", "x/other-1440.png"], ["client/src/lib/x.ts", "tests/e2e/machine-health-checks.spec.ts"]);
    await pick(["a/sidebar-row/x.png"], ["client/src/components/Board/Card.tsx"]);
    await pick(["a/board/x.png"], ["server/x.ts"]);
    const shots = ["model-panels-providers/providers-level-1440.png", "visual-proof/machine-health-checks-375.png", "visual-proof/machine-health-checks-1440.png"];
    await pick(shots, ["client/src/components/Settings/ProvidersLevel.tsx"], [health]);
    await pick(shots.slice(0, 1), ["client/src/components/Settings/ProvidersLevel.tsx"], [{ ...health, text: "nothing here" }]);
    await pick(lines("e2e-screens-files.txt"), lines("touched-files.txt"));
    // Composed names, and the card's own spec ahead of one it did not touch.
    const hover = { file: "tests/e2e/chat-file-hover.spec.ts", text: "shoot(page, `file-hover-${name}-${theme}`)", rank: 1 };
    const label = { file: "tests/e2e/permission-policy.spec.ts", text: 'proofShots(page, "composer-label")', rank: 3 };
    const named = ["v/composer-label-1440.png", "v/file-hover-text-light-375.png", "v/file-hover-text-light-1440.png", "v/native-first-page-1440-dark.png"];
    const card = ["client/src/components/Chat/Message.tsx"];
    await pick(named, card, [hover, label]);
    await pick(named, card, [{ ...hover, text: "`x/native-first-page-${width}-${scheme}.png`" }]);
    await pick(named, card, [{ ...hover, text: "`${name}-${theme}` `tab-${id}` `è-file-${x}`" }]);
    await pick(named, [...card, hover.file], [{ ...hover, text: "nothing" }, label]);
    const stems = ["board-card", "after", "sidebar-row", "machine-health-checks", "tab", "chat-message", "Trail", "hidden", "noext", "X-1440", "abc"];
    for (let i = 0; i < 1500; i++) {
      const paths = r.some(7, () => `${r.pick(["", "e2e-screens/", "card-evidence-1/1440/"])}${r.pick(stems)}${r.pick(["", "-1440", "-375", "-99", "-12345", "-٣٣٣"])}${r.pick([".png", ".png", ".PNG", ".webm", ".jpg", ""])}`);
      const written = () => { const s = r.pick(stems); return r.pick([s, s, `\`${s.slice(0, 5)}\${x}\``, `\`v/\${a}-${s}-\${b}.png\``, `\`${s}-\${w}\``]); };
      const specs = r.chance(0.4) ? r.some(3, () => ({ file: `tests/e2e/${r.pick(stems)}.spec.ts`, text: r.some(3, written).join(" "), rank: r.pick([-1, 0, 1, 2, 3, 0.5]) })) : [];
      const touched = r.some(5, () => r.pick(TOUCHED));
      if (specs.length && r.chance(0.3)) touched.push(r.pick(specs).file);
      await pick(paths, touched, specs);
    }
    count("ci-card-evidence, pickEvidencePreview", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 120_000);

  /** A checkout with the two specs of the real sample. */
  const checkout = () => {
    const cwd = scratch("checkout");
    mkdirSync(join(cwd, "tests/e2e"), { recursive: true });
    for (const s of ["machine-security-view", "model-panels-providers"]) writeFileSync(join(cwd, "tests/e2e", `${s}.spec.ts`), readFileSync(join(FX, `${s}.spec.ts.txt`), "utf8"));
    return cwd;
  };
  type Gh = { list?: { code: number; out: string }; own?: Record<string, string> | null; screens?: Record<string, string> | null; diff?: { code: number; out: string } };
  const ghOf = (g: Gh, seen: unknown[]) => async (argv: string[], cwd: string) => {
    seen.push([argv.map((a, i) => (argv[i - 1] === "-D" ? basename(a) : a)), cwd]);
    if (argv[0] === "git") return g.diff ?? { code: 0, out: "" };
    if (argv[2] === "list") return g.list ?? { code: 0, out: "42\n" };
    const files = argv.includes("e2e-screens") ? g.screens : g.own;
    return files ? artifact(argv, files) : { code: 1, out: "no artifact" };
  };
  const content = (paths: string[]) => paths.map((p) => [basename(p), readFileSync(p, "utf8")]);
  const real = Object.fromEntries(lines("e2e-screens-files.txt").map((f) => [`e2e-screens/${f}`, f]));
  const shards = Object.fromEntries(["card-evidence-0", "card-evidence-3"].flatMap((s) => ["after-1440", "after-375"].map((d) => [`${s}/chat-row/${d}/shot.png`, `${s}/${d}`])));

  // The real suite and the real sources: what each file of the client, the server and the shared code selects.
  test("relatedSpecs: this repository, file by file and 60 generated branches", async () => {
    const tally = new Tally();
    const r = seeded(23);
    const cwd = join(import.meta.dir, "../../..");
    const files = ["client/src", "server", "shared", "relay", "cli", "tests/e2e"]
      .flatMap((root) => (readdirSync(join(cwd, root), { recursive: true }) as string[]).map((f) => `${root}/${f}`))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes("node_modules")).sort();
    expect(files.length).toBeGreaterThan(500);
    const check = async (touched: string[]) => {
      const slim = (specs: Array<{ file: string; text: string; rank: number }>) => specs.map((s) => ({ file: s.file, rank: s.rank, text: s.text.length }));
      tally.check("relatedSpecs", { touched }, slim(relatedSpecs(cwd, touched)), slim((await call("relatedSpecs", { cwd, touched })) as never));
    };
    for (let i = 0; i < 60; i++) await check(Array.from({ length: 1 + r.int(30) }, () => r.pick(files)));
    for (let i = 0; i < 150; i++) await check([r.pick(files)]);
    await check(["client/src/gone.tsx", "tests/e2e/gone.spec.ts"]);
    count("ci-card-evidence, relatedSpecs", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 300_000);

  test("fetchCardEvidence: written runs and 200 generated ones", async () => {
    const tally = new Tally();
    const r = seeded(23);
    const bring = async (name: string, g: Gh, touched?: string[], cwd = "/nowhere") => {
      const [a, b]: [unknown[], unknown[]] = [[], []];
      const out = scratch("out");
      const result = { preview: null as string | null, runFound: false };
      const files = await cardEvidence.fetchCardEvidence({ cwd, sha: COMMIT, outDir: join(out, "ts"), run: ghOf(g, a), touched, result });
      const ts = { files: content(files), preview: result.preview && basename(result.preview), runFound: result.runFound, made: existsSync(join(out, "ts")) };
      const got = await call("fetchEvidence", { cwd, sha: COMMIT, outDir: join(out, "rust"), touched: touched ?? [], media: out }, { ...pictureDoors, spawn: async (argv, dir) => ({ ...(await ghOf(g, b)(argv, dir)), err: "" }) });
      const rust = got.threw ? got : { files: content(got.files), preview: got.preview && basename(got.preview), runFound: got.runFound, made: existsSync(join(out, "rust")) };
      tally.check(`fetchCardEvidence, ${name}`, { g, touched }, [ts, a], [rust, b]);
    };
    await bring("the run's own artifact", { own: { "card-evidence-1/after-1440.png": "x", "card-evidence-1/clip.webm": "y", "card-evidence-1/notes.txt": "z" } });
    await bring("two shards", { own: shards });
    await bring("no run", { list: { code: 1, out: "" } });
    await bring("an id that is not a number", { list: { code: 0, out: "null\n" } });
    await bring("an empty id", { list: { code: 0, out: "\n" } });
    await bring("no artifact", {});
    await bring("the real sample", { screens: real }, lines("touched-files.txt"), checkout());
    await bring("three files with one name", { own: { "s0/k/shot.png": "1", "s1/j/k/shot.png": "2", "s2/l/k/shot.png": "3" } });
    for (let i = 0; i < 200; i++) {
      const files = () => (r.chance(0.2) ? null : Object.fromEntries(r.some(12, () => [`${r.pick(FOLDERS)}/${r.pick(NAMES)}`, r.chance(0.1) ? "" : `c${r.int(1000)}`])));
      await bring("generated", { own: files(), screens: files() }, r.chance(0.1) ? undefined : r.some(4, () => r.pick(TOUCHED)));
    }
    count("ci-card-evidence, fetchCardEvidence", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 180_000);

  test("attachCardEvidence: every way it ends", async () => {
    const tally = new Tally();
    const own = join(scratch("own"), "agent-shot.png");
    writeFileSync(own, "png");
    const ui = { code: 0, out: " client/src/components/Board/Card.tsx \n\n" };
    const shot = { "e2e-screens/board-card/a-1440.png": "one", "e2e-screens/b.webm": "two" };
    type Case = { gh?: Gh; task?: Record<string, unknown> | null; at?: { sha: string; cwd: string }; repo?: string | null | "throw"; there?: boolean; fails?: string };
    const cases: Record<string, Case> = {
      "a picture of the touched part": { gh: { diff: ui, screens: shot } }, "over an automatic preview": { gh: { diff: ui, screens: shot }, task: { deliveryCommit: COMMIT, previewImage: "/x/task-previews/99bfb5b7.png" } },
      "an agent's own preview stays": { gh: { diff: ui, screens: shot }, task: { deliveryCommit: COMMIT, previewImage: own } }, "no picture of the touched part": { gh: { diff: ui, screens: { "e2e-screens/other.png": "x" } } },
      "nothing touched on screen": { gh: { diff: { code: 0, out: "server/x.ts\n" }, screens: shot } }, "no artifact": { gh: { diff: ui } }, "no artifact, no interface": {}, "no run": { gh: { diff: ui, list: { code: 1, out: "" } } }, "git cannot tell": { gh: { diff: { code: 128, out: "client/src/A.tsx" }, screens: shot } },
      "no card": { task: null }, "no commit": { task: {} }, "no repository": { repo: null }, "an empty repository": { repo: "" }, "a repository door that fails": { repo: "throw" }, "at a commit of its own": { gh: { diff: ui, screens: shot }, at: { sha: OTHER, cwd: "/at" }, task: null },
      "brought already": { gh: { diff: ui, screens: shot }, there: true }, "a comment that fails": { gh: { diff: ui, screens: shot }, fails: "addComment" }, "an update that fails": { gh: { diff: ui, screens: shot }, fails: "update" }, "a read that fails": { gh: { diff: ui, screens: shot }, fails: "get" },
      "the real sample": { gh: { diff: { code: 0, out: lines("touched-files.txt").join("\n") }, screens: real }, repo: checkout() },
      // `<home>` is each side's own: a shot this function put on the card for an earlier commit.
      "over an earlier commit's shot": { gh: { diff: ui, screens: shot }, task: { deliveryCommit: COMMIT, previewImage: "<home>/media/ci-evidence/card-1/000000000000/a.png" } },
      "no picture over an earlier commit's shot": { gh: { diff: { code: 0, out: "server/x.ts\n" } }, task: { deliveryCommit: COMMIT, previewImage: "<home>/media/ci-evidence/card-1/000000000000/a.png" } },
      "no matching shot over an earlier one": { gh: { diff: ui, screens: { "e2e-screens/other.png": "x" } }, task: { deliveryCommit: COMMIT, previewImage: "<home>/media/ci-evidence/card-1/000000000000/a.png" } },
    };
    for (const [name, c] of Object.entries(cases)) {
      const seenBy = async (side: "ts" | "rust") => {
        const home = scratch(`home-${side}`);
        const seen: unknown[] = [];
        const given = c.task === undefined ? { deliveryCommit: COMMIT } : c.task;
        const task = given && typeof given.previewImage === "string" ? { ...given, previewImage: given.previewImage.replace("<home>", home) } : given;
        const told = (what: string, value: unknown) => { seen.push([what, value]); if (c.fails === what) throw new Error(`${what} failed`); };
        const svc = { get: () => { if (c.fails === "get") throw new Error("get failed"); return task ? { task, comments: [] } : undefined; }, addComment: (x: any) => told("addComment", x), update: (x: any) => { told("update", x); return {}; } };
        const sha = c.at?.sha ?? COMMIT;
        if (c.there) mkdirSync(join(home, "media/ci-evidence/card-1", sha.slice(0, 12)), { recursive: true });
        const run = ghOf(c.gh ?? {}, seen);
        const repo = c.repo === undefined ? "/repo" : c.repo;
        if (side === "ts") {
          const before = process.env.TOPICS_HOME;
          process.env.TOPICS_HOME = home;
          try { await realAttach({ svc: svc as any, repoOf: async () => { if (repo === "throw") throw new Error("no repo"); return repo; }, taskId: "card-1", run, at: c.at }); }
          finally { if (before === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = before; }
        } else {
          const doors = { ...pictureDoors, get: () => svc.get() ?? null, addComment: svc.addComment, update: svc.update, spawn: async (argv: string[], dir: string) => ({ ...(await run(argv, dir)), err: "" }) };
          const got = await call("attachEvidence", { taskId: "card-1", at: c.at ?? null, repo: repo === "throw" ? null : repo, media: join(home, "media") }, doors);
          if (got?.threw) seen.push(got);
        }
        return erased(seen, home);
      };
      tally.check(`attachCardEvidence, ${name}`, c, await seenBy("ts"), await seenBy("rust"));
      count("ci-card-evidence, attachCardEvidence");
    }
    expect(tally.report()).toEqual(clean);
  }, 120_000);
});

// ── the waits for a pull request ────────────────────────────────────────────

const REPO_PATH = "repos/armonia/topics-app";
const SAMPLE_SHA = "db75ed71157d21bbe1e80f021750dafa299bdc5b";
const CHECKS_PATH = `${REPO_PATH}/commits/${SAMPLE_SHA}/check-runs?per_page=100&page=1`;
const STATUS_PATH = `${REPO_PATH}/commits/${SAMPLE_SHA}/status?per_page=100&page=1`;
const RUNS_PATH = `${REPO_PATH}/actions/runs?head_sha=${SAMPLE_SHA}&per_page=100&page=1`;
const RULES_PATH = `${REPO_PATH}/rules/branches/main`;
const BRANCH_PATH = `${REPO_PATH}/branches/main`;
type Answers = Record<string, any>;
const sample = (): Answers => JSON.parse(readFileSync(join(import.meta.dir, "../../../server/pr-waits/fixtures/pr-5118.rest.json"), "utf8"));
const checkRun = (a: Answers, name: string) => a[CHECKS_PATH].check_runs.find((c: { name: string }) => c.name === name);
type Reply = { code: number; out: string; err: string };
/** GitHub by path; `raw` answers go as they are. A path it does not know fails. */
const restOf = (answers: Answers, seen: unknown[], graphql?: Reply) => async (argv: string[]): Promise<Reply> => {
  seen.push(argv);
  if (argv[2] === "graphql") return graphql!;
  const got = answers[argv[3]!];
  if (got?.raw) return got.raw;
  if (got === undefined) return { code: 1, out: "HTTP/2.0 502 Bad Gateway\n\n{}", err: "gh: Bad Gateway (HTTP 502)" };
  return { code: 0, out: `HTTP/2.0 200 OK\n\n${JSON.stringify(got)}`, err: "" };
};
const refused = (code: number, body = "{}"): { raw: Reply } => ({ raw: { code: 1, out: `HTTP/2.0 ${code} X\n\n${body}`, err: `gh: X (HTTP ${code})` } });

const variants = (): Record<string, Answers> => {
  const make = (f: (a: Answers) => void) => { const a = sample(); f(a); return a; };
  const page = (path: string, n: number) => path.replace(/page=1$/, `page=${n}`);
  return {
    sample: sample(),
    "a required check failed": make((a) => { checkRun(a, "verdict").conclusion = "failure"; }),
    "a check queued": make((a) => { Object.assign(checkRun(a, "unit"), { status: "queued", conclusion: null }); }),
    "a check running": make((a) => { Object.assign(checkRun(a, "unit"), { status: "in_progress", conclusion: null }); }),
    "a required check that never reported": make((a) => { a[CHECKS_PATH].check_runs = a[CHECKS_PATH].check_runs.filter((c: any) => c.name !== "verdict"); }),
    "required by classic protection": make((a) => { a[RULES_PATH] = []; a[BRANCH_PATH].protection.required_status_checks.contexts = ["verdict"]; checkRun(a, "verdict").conclusion = "failure"; }),
    "nothing required": make((a) => { a[RULES_PATH] = []; }),
    "an older run red": make((a) => { const [older] = a[CHECKS_PATH].check_runs.filter((c: any) => c.name === "overlap").sort((x: any, y: any) => x.id - y.id); older.conclusion = "failure"; }),
    "two pages": make((a) => { const smoke = checkRun(a, "smoke (macos-latest)"); a[CHECKS_PATH].check_runs = Array.from({ length: 100 }, () => checkRun(a, "verdict")); a[page(CHECKS_PATH, 2)] = { check_runs: [smoke] }; }),
    "a full page and an empty one": make((a) => { a[STATUS_PATH].statuses = Array.from({ length: 100 }, (_, i) => ({ context: `s${i}`, state: "failure" })); a[page(STATUS_PATH, 2)] = { statuses: [] }; }),
    "too many pages": make((a) => { for (let p = 1; p <= 10; p++) a[page(STATUS_PATH, p)] = { statuses: Array.from({ length: 100 }, (_, i) => ({ context: `s${p}-${i}`, state: "success" })) }; }),
    "a page that fails": make((a) => { a[CHECKS_PATH].check_runs = Array.from({ length: 100 }, () => checkRun(a, "verdict")); }),
    "a status failed": make((a) => { a[STATUS_PATH].statuses[0].state = "failure"; }),
    "a branch that is gone": make((a) => { a[BRANCH_PATH] = refused(404); }),
    "a branch that cannot be read": make((a) => { a[BRANCH_PATH] = refused(403); }),
    "a branch without protection": make((a) => { a[BRANCH_PATH] = {}; }),
    "rules that cannot be read": make((a) => { a[RULES_PATH] = refused(500); }),
    "rules of other kinds": make((a) => { a[RULES_PATH] = [{ type: "pull_request" }, { type: "required_status_checks" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "verdict" }, { context: "verdict" }, { context: "unit" }] } }]; }),
    "a branch with a slash": make((a) => { a[`${REPO_PATH}/pulls/5118`].base.ref = "release/1 è"; a[`${REPO_PATH}/rules/branches/release%2F1%20%C3%A8`] = []; a[`${REPO_PATH}/branches/release%2F1%20%C3%A8`] = refused(404); }),
    "no list of checks": make((a) => { a[CHECKS_PATH] = { message: "x" }; }),
    "runs that cannot be read": make((a) => { a[RUNS_PATH] = refused(502, "<html>"); }),
    "nothing at all": {},
    "a long error": { [`${REPO_PATH}/pulls/5118`]: { raw: { code: 1, out: "", err: `  ${"e".repeat(400)}\nend ` } } },
    "an error on stdout": { [`${REPO_PATH}/pulls/5118`]: { raw: { code: 4, out: "no headers here", err: "" } } },
    "more than ten names": make((a) => { a[CHECKS_PATH].check_runs = Array.from({ length: 13 }, (_, i) => ({ id: i, name: `check ${i}`, status: "completed", conclusion: "failure", app: null, check_suite: null })); }),
    "a name that would break the line": make((a) => { Object.assign(checkRun(a, "unit"), { name: `unit\n\u2028evil${"n".repeat(100)}`, conclusion: "failure" }); }),
  };
};

describe("waits for a pull request", () => {
  test("judgeChecks and readHeadChecks: the real sample, its variants and 1500 generated heads", async () => {
    const tally = new Tally();
    const r = seeded(31);
    const judge = async (rollup: string, head: any) => {
      const plain = { ...head, required: [...head.required] };
      tally.check("judgeChecks", { rollup, head: plain }, prChecks.judgeChecks(rollup, head, (n) => `<${n}>`), await call("judgeChecks", { rollup, head: plain }));
    };
    for (const [name, answers] of Object.entries(variants())) {
      const [a, b]: [unknown[], unknown[]] = [[], []];
      let head: any = null;
      const ts = await ofResult(async () => { head = await prChecks.readHeadChecks("armonia/topics-app", 5118, restOf(answers, a) as any); return { ...head, required: [...head.required] }; });
      const rust = await call("readHeadChecks", { repo: "armonia/topics-app", number: 5118 }, { spawn: restOf(answers, b) });
      tally.check(`readHeadChecks, ${name}`, name, [ts, a], [rust, b]);
      if (head) await judge("FAILURE", head);
    }
    const names = ["verdict", "unit", "e2e (1)", "è", "a b", ""];
    for (let i = 0; i < 1500; i++) {
      const suites = [1, 2, 3, undefined, null];
      await judge(r.pick(["FAILURE", "ERROR", "PENDING"]), {
        checkRuns: r.some(r.chance(0.1) ? 30 : 6, () => ({ id: r.int(20), name: r.chance(0.1) ? `n${r.int(30)}` : r.pick(names), status: r.pick(["completed", "completed", "completed", "completed", "queued", "in_progress"]), conclusion: r.pick(["success", "success", "neutral", "skipped", "failure", "cancelled", "timed_out", "action_required", null]),
          app: r.pick([{ slug: "github-actions" }, { slug: "github-actions" }, { slug: "other" }, {}, null]), check_suite: r.pick([null, ...suites.map((id) => ({ id }))]) })),
        statuses: r.some(2, () => ({ context: r.pick(names), state: r.pick(["success", "success", "pending", "failure", "error"]) })),
        workflowRuns: r.some(4, () => ({ check_suite_id: r.pick(suites), workflow_id: r.int(3), event: r.pick(["push", "pull_request"]) })),
        required: new Set(r.some(2, () => r.pick(names))),
      });
    }
    count("pr-waits, readHeadChecks", Object.keys(variants()).length);
    count("pr-waits, judgeChecks", tally.count - Object.keys(variants()).length);
    expect(tally.report()).toEqual(clean);
  }, 180_000);

  const graph = (pr: unknown): Reply => ({ code: 0, out: JSON.stringify({ data: { repository: { pullRequest: pr } } }), err: "" });
  const rolled = (state: string | null) => ({ nodes: [{ commit: { statusCheckRollup: state === null ? null : { state } } }] });
  const REMOVED = { __typename: "RemovedFromMergeQueueEvent", reason: "FAILED_CHECKS" };
  const ADDED = { __typename: "AddedToMergeQueueEvent" };

  test("ghPrReader: an answer that is the word null", async () => {
    const answer: Reply = { code: 0, out: "null", err: "" };
    const ts = await prWaits.ghPrReader(restOf({}, [], answer) as any)("o/r", 1);
    const rust = await call("readPullRequest", { repo: "o/r", number: 1 }, { spawn: restOf({}, [], answer) });
    count("pr-waits, ghPrReader");
    expect(rust.ok).toEqual(ts.ok);
  });

  test("ghPrReader: every shape of the answer", async () => {
    const tally = new Tally();
    const cases: Array<[Reply, Answers]> = [
      [{ code: 1, out: "", err: `  ${"boom ".repeat(100)}` }, {}], [{ code: 137, out: " killed ", err: "" }, {}], [graph(null), {}], [{ code: 0, out: '{"data":{"repository":null}}', err: "" }, {}], [{ code: 0, out: "{}", err: "" }, {}], [{ code: 0, out: "{", err: "" }, {}],
      [graph({}), {}], [graph({ state: "DRAFT" }), {}],
    ];
    for (const state of ["OPEN", "CLOSED", "MERGED"]) {
      for (const rollup of [null, "SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR", ""]) {
        for (const entry of [undefined, null, {}, { state: "QUEUED", position: 2 }, { state: "LOCKED", position: 0 }]) {
          for (const nodes of [undefined, [], [ADDED, REMOVED], [REMOVED, ADDED], [{ __typename: REMOVED.__typename }], [{ ...REMOVED, reason: null }]]) {
            cases.push([graph({ state, mergeCommit: state === "MERGED" ? { oid: M1 } : null, mergeQueueEntry: entry, commits: rolled(rollup), timelineItems: nodes && { nodes } }), rollup === "ERROR" ? {} : sample()]);
          }
        }
      }
    }
    for (const answers of Object.values(variants())) cases.push([graph({ state: "OPEN", commits: rolled("FAILURE") }), answers]);
    // The words of the JSON parser are its own.
    const words = (v: any) => JSON.parse(JSON.stringify(v).replace(/unreadable answer \([^"]*\)/, "unreadable answer"));
    for (const [graphql, answers] of cases) {
      const [a, b]: [unknown[], unknown[]] = [[], []];
      const ts = await prWaits.ghPrReader(restOf(answers, a, graphql) as any)("armonia/topics-app", 5118);
      const rust = await call("readPullRequest", { repo: "armonia/topics-app", number: 5118 }, { spawn: restOf(answers, b, graphql) });
      tally.check("ghPrReader", graphql, [words(ts), a], [words(rust), b]);
    }
    count("pr-waits, ghPrReader", tally.count);
    expect(tally.report()).toEqual(clean);
  }, 180_000);

  const MIGRATION = readFileSync(join(import.meta.dir, "../../../server/db/migrations/20261221182438-pr-waits.sql"), "utf8");
  const T0 = Date.parse("2026-12-21T10:00:00Z");
  type Look = "throw" | null | Record<string, unknown>;
  type PrStep = { op: "create" | "cancel" | "sweep" | "get"; now: number; wait?: number; look?: Look; wake?: string; closed?: string[]; [k: string]: unknown };
  const look = (more: object = {}) => ({ state: "OPEN", mergeCommit: null, inMergeQueue: false, queueState: null, queuePosition: null, ejectedReason: null, checks: "PENDING", ...more });
  const create = (more: object = {}): PrStep => ({ op: "create", now: T0, sessionKey: "chat-1", repo: "o/r", prNumber: 7, until: "merged", expiresAt: "2026-12-21T12:00:00Z", ...more });
  const sweep = (l: Look, more: object = {}): PrStep => ({ op: "sweep", now: T0 + 1000, look: l, wake: "done", ...more });
  const see = (wait = 0): PrStep => ({ op: "get", now: T0, wait });

  async function play(tally: Tally, name: string, steps: PrStep[], gh?: { answers: Answers; graphql: Reply }, named: Array<{ repo: string; prNumber: number }> = []) {
    const side = () => {
      const file = join(scratch("waits"), "w.db");
      const db = new Database(file, { create: true });
      db.run("PRAGMA journal_mode = WAL");
      db.exec(MIGRATION);
      const events: unknown[] = [];
      let step: PrStep = steps[0]!;
      const read = (repo: string, number: number) => { events.push(["read", repo, number]); if (step.look === "throw") throw new Error("GitHub is down"); return step.look ?? null; };
      const wake = (id: string, owner: string, text: string | null) => { events.push(["wake", id, owner, text]); if (step.wake === "throw") throw new Error("busy"); return step.wake ?? "done"; };
      return { file, db, events, read, wake, open: (key: string) => !step.closed?.includes(key), at: (i: number) => { step = steps[i]!; }, rows: () => db.query("SELECT * FROM pr_waits ORDER BY rowid").all() as any[] };
    };
    const a = side();
    let now = T0;
    const waits = prWaits.createPrWaits({
      db: a.db, now: () => new Date(now), chatOpen: a.open, onChanged: (id) => { a.events.push(["changed", id]); },
      watched: () => named, onEnded: (repo, number, state) => { a.events.push(["ended", repo, number, state]); },
      wakeChat: async (t) => a.wake(t.id, t.ownerId, t.wakeText) as any,
      read: gh ? prWaits.ghPrReader(restOf(gh.answers, a.events, gh.graphql) as any) : async (repo, number) => ({ ok: true, value: a.read(repo, number) as any }),
    });
    const ids: string[] = [];
    const ts: unknown[] = [];
    for (const [i, s] of steps.entries()) {
      a.at(i);
      now = s.now;
      const id = ids[s.wait ?? -1] ?? "nobody";
      if (s.op === "create") {
        try { const w = waits.create(s as any); ids.push(w.id); ts.push(w); }
        catch (e) { if (!(e instanceof prWaits.PrWaitRefused)) throw e; ts.push({ refused: e.message }); }
      } else ts.push(s.op === "cancel" ? waits.cancel(id) : s.op === "get" ? waits.get(id) : await waits.sweep());
    }
    const b = side();
    const rust = await call("prWaits", { db: b.file, steps, gh: !!gh, named }, {
      step: (i) => b.at(i), readPr: (repo, number) => b.read(repo, number), chatOpen: (key) => b.open(key), wake: (id, owner, text) => b.wake(id, owner, text),
      ...(gh ? { spawn: restOf(gh.answers, b.events, gh.graphql) } : {}),
    }, (event, args) => { b.events.push([event, ...(args as unknown[])]); });
    tally.check(`pr waits, ${name}: answers`, steps, erased(ts), erased(rust));
    tally.check(`pr waits, ${name}: events`, steps, erased(a.events), erased(b.events));
    tally.check(`pr waits, ${name}: rows`, steps, erased(a.rows()), erased(b.rows()));
    // The instants are the ones of the fake clock: they are compared as they are.
    const times = (rows: any[]) => rows.map((w) => [w.expires_at, w.created_at]);
    tally.check(`pr waits, ${name}: times`, steps, times(a.rows()), times(b.rows()));
    a.db.close();
    b.db.close();
    count("pr-waits, createPrWaits");
  }

  test("createPrWaits: refusals, outcomes and deliveries", async () => {
    const tally = new Tally();
    const queued = look({ inMergeQueue: true, queueState: "QUEUED", queuePosition: 2 });
    const merged = look({ state: "MERGED", mergeCommit: "abcdef0123456789", checks: "SUCCESS", checkNotes: "cancelled, not required: smoke" });
    for (const bad of [
      ...["x", "a/b/c", "/r", "o/", "o r/x", "è/x", "", "o/r\n"].map((repo) => ({ repo })), ...[0, -1, 1.5, "7", null].map((prNumber) => ({ prNumber })), ...["soon", "", "MERGED"].map((until) => ({ until })),
      ...["", "soon", "2026-12-21T10:00:00Z", "2026-12-21T09:00:00Z", "2027-01-20T10:00:00.000Z", "2027-01-20T10:00:00.001Z", "2026-12-22", "2026-12-21T13:00:00+02:00", "2026-12-21T14:00:00.123456Z", "2026-12-21T15:00Z"].map((expiresAt) => ({ expiresAt })),
      { repo: "A_b.c-1/x.Y" }, { prNumber: 2 ** 31 },
    ]) await play(tally, "create", [create(bad), see()]);
    await play(tally, "queued, then merged, woken once", [create(), sweep(queued), see(), sweep(queued), sweep(merged), see(), sweep(merged)]);
    await play(tally, "named by a chat", [create(), sweep(merged), sweep(merged), sweep(queued), sweep(queued), sweep(merged)], undefined, [{ repo: "o/named", prNumber: 9 }]);
    await play(tally, "dequeued", [create({ until: "dequeued" }), sweep(queued), sweep(look()), sweep(look({ ejectedReason: "FAILED\nCHECKS" })), see()]);
    await play(tally, "dequeued with no reason", [create({ until: "dequeued" }), sweep(look({ ejectedReason: " " })), see()]);
    await play(tally, "a state of the queue that is unknown", [create(), sweep(look({ inMergeQueue: true })), see()]);
    await play(tally, "thrown out, waiting for the merge", [create(), sweep(look({ ejectedReason: `x${"y".repeat(100)}` })), see()]);
    for (const checks of [null, "", "PENDING", "EXPECTED", "UNKNOWN", "SUCCESS", "FAILURE", "CANCELLED"]) await play(tally, "checks done", [create({ until: "checks_done" }), sweep(look({ checks, checkNotes: "" })), see()]);
    for (const until of prWaits.PR_UNTIL) await play(tally, "closed", [create({ until }), sweep(look({ state: "CLOSED", ejectedReason: "x" })), see()]);
    const late = { now: Date.parse("2026-12-21T12:00:00Z") };
    await play(tally, "the deadline, seen before", [create(), sweep(queued), sweep("throw", late), see(), sweep(null, late)]);
    await play(tally, "the deadline, never read", [create(), sweep("throw"), sweep(null), sweep("throw", late), see()]);
    await play(tally, "the deadline, one millisecond early", [create(), sweep(look(), { now: late.now - 1 }), sweep(look(), late), see()]);
    await play(tally, "merged at the deadline", [create(), sweep(merged, late), see()]);
    await play(tally, "cancelled", [create(), { op: "cancel", now: T0, wait: 0 }, { op: "cancel", now: T0, wait: 0 }, { op: "cancel", now: T0 }, sweep(merged), see(), see(9)]);
    await play(tally, "a busy chat", [create(), sweep(merged, { wake: "retry" }), see(), sweep(merged, { wake: "throw" }), sweep(merged), sweep(merged), see()]);
    await play(tally, "a chat that is gone", [create(), sweep(merged, { wake: "gone" }), see(), sweep(merged)]);
    await play(tally, "asked again", [create(), create({ repo: "O/R", now: T0 + 60_000, expiresAt: "2026-12-21T15:00:00Z" }), create({ until: "dequeued" }), create({ expiresAt: "2026-12-21T11:00:00Z" }), see(), see(1), sweep(merged), see()]);
    await play(tally, "a chat that closed", [create(), create({ sessionKey: "chat-2" }), sweep(look(), { closed: ["chat-1"] }), see(), see(1)]);
    const r = seeded(32);
    for (let i = 0; i < 200; i++) {
      const steps: PrStep[] = [];
      let made = 0;
      for (let n = 3 + r.int(9), now = T0; n > 0; n--) {
        now += r.pick([0, 30_000, 3_600_000]);
        const op = made === 0 ? "create" : r.pick(["create", "sweep", "sweep", "sweep", "sweep", "cancel", "get"] as const);
        const session = `chat-${r.int(3)}`;
        if (op === "create") {
          made += 1;
          steps.push(create({ now, sessionKey: session, prNumber: r.int(4) + 1, until: r.pick(prWaits.PR_UNTIL), expiresAt: new Date(now + r.pick([1, 3_600_000, 7_200_000])).toISOString() }));
        } else if (op === "sweep") {
          const l = r.pick<Look>(["throw", null, look({ state: r.pick(["OPEN", "OPEN", "OPEN", "MERGED", "CLOSED"]), mergeCommit: r.pick([null, "", "abc", M1]), inMergeQueue: r.chance(0.4), queueState: r.pick([null, "", "QUEUED"]), queuePosition: r.pick([null, 0, 3]), ejectedReason: r.pick([null, "", "MANUAL", "a\u007fb"]), checks: r.pick([null, "PENDING", "SUCCESS", "FAILURE"]), checkNotes: r.pick([undefined, "", "failed, required: unit"]) })]);
          steps.push(sweep(l, { now, wake: r.pick(["done", "done", "retry", "gone", "throw"]), closed: r.chance(0.15) ? [session] : [] }));
        } else steps.push({ op, now, wait: r.int(made) });
      }
      await play(tally, "generated", steps);
    }
    for (const [name, answers] of Object.entries(variants())) {
      for (const [state, until] of [["OPEN", "checks_done"], ["MERGED", "merged"]] as const) {
        const graphql = graph({ state, mergeCommit: state === "MERGED" ? { oid: M1 } : null, commits: rolled("FAILURE") });
        await play(tally, `from GitHub's answers, ${name}`, [create({ repo: "armonia/topics-app", prNumber: 5118, until }), sweep(null), see()], { answers, graphql });
      }
    }
    expect(tally.report()).toEqual(clean);
  }, 300_000);
});

// ── the rerun of an empty CI ────────────────────────────────────────────────

describe("the card that waits for a broken CI", () => {
  test("createCiRerunAsk: written cases and 250 generated ones", async () => {
    const tally = new Tally();
    const PATH = ".github/workflows/ci.yml";
    type Case = { card?: Partial<CardSeed>; tried?: { commit: string; tries: number; ago: number } | null; runs?: any; jobs?: any; rerun?: boolean[]; repo?: string | null | "throw"; door?: boolean; name?: string | null };
    const dead = (id = 1) => ({ id, status: "completed", conclusion: "failure", path: PATH });
    async function ask(name: string, c: Case) {
      const half = async (side: "ts" | "rust") => {
        const db = freshDb();
        const svc = createTaskService(db);
        const columns: Record<string, unknown> = { project_id: "p1", text: "t", status: "review", created_at: AT(10), updated_at: AT(10), ...card({ checks_state: "unknown", ...c.card }) };
        db.query(`INSERT INTO tasks (${Object.keys(columns).join(",")}) VALUES (${Object.keys(columns).map(() => "?").join(",")})`).run(...(Object.values(columns).map((v) => v ?? null) as any[]));
        if (c.tried) db.run("UPDATE tasks SET ci_rerun_commit = ?, ci_rerun_tries = ?, ci_rerun_at = ?", [c.tried.commit, c.tried.tries, Date.now() - c.tried.ago]);
        const log: unknown[] = [];
        const accepted = [...(c.rerun ?? [])];
        const port = {
          runs: async (repo: string, sha: string) => { log.push(["runs", repo, sha]); return c.runs ? { ok: true, value: c.runs } : { ok: false, error: "no runs" }; },
          jobs: async (repo: string, id: number) => { log.push(["jobs", repo, id]); return c.jobs === null ? { ok: false, error: "no jobs" } : { ok: true, value: c.jobs?.[id] ?? [] }; },
          rerun: async (repo: string, id: number) => { log.push(["rerun", repo, id]); return accepted.shift() ?? true ? { ok: true, value: undefined } : { ok: false, error: "refused" }; },
        };
        const store = zeroJob.sqliteZeroJobRerunStore(db);
        const repo = c.repo === undefined ? "/repo" : c.repo;
        const repoOf = () => { if (repo === "throw") throw new Error("no repo"); return repo; };
        const named = c.name === undefined ? "o/r" : c.name;
        const publish = (m: any) => { log.push(["publish", m.type, m.projectId, m.task.id, m.task.status, m.task.humanAsk ?? null]); };
        const unwrapped = (method: "runs" | "jobs" | "rerun") => async (...a: any[]) => { const got: any = await (port[method] as any)(...a); if (!got.ok) throw new Error(got.error); return got.value ?? null; };
        const run = async () => {
          const task = svc.get(ID)!.task;
          if (side === "ts") {
            await createCiRerunAsk({ svc, broadcast: publish, ...(c.door === false ? {} : { integrationRepo: async () => repoOf() }), store, port: port as any, repoName: async () => named })(task);
            return;
          }
          await driver.call("rerunAsk", { task, offers: { integrationRepo: c.door !== false } }, remoteOf({
            ...boardDoors({ db, svc }), integrationRepo: repoOf, repo: () => { if (named === null) throw new Error("not GitHub"); return named; },
            runs: unwrapped("runs"), jobs: unwrapped("jobs"), rerun: unwrapped("rerun"), storeGet: (id) => store.get(id) ?? null, storeSet: (id, rec) => { store.set(id, rec); }, publish,
          }));
        };
        await run();
        const second = log.length;
        await run();
        const ago = (t: number) => (t ? Math.round((Date.now() - t) / 60_000) : null);
        const tasks = db.query("SELECT * FROM tasks").all().map((t: any) => ({ ...t, ci_rerun_at: ago(t.ci_rerun_at) }));
        const seen = erased({ log, second, tasks, comments: db.query("SELECT * FROM task_comments ORDER BY rowid").all() });
        db.close();
        return seen;
      };
      tally.check(`rerun, ${name}`, c, await half("ts"), await half("rust"));
      count("tasks-ci-rerun");
    }
    const PAUSE = zeroJob.ZERO_JOB_RERUN_PAUSE_MS;
    await ask("a dead run is asked again, once", { runs: [dead()] });
    await ask("a run with jobs is not", { runs: [dead()], jobs: { 1: [{ id: 9 }] } });
    await ask("the ceiling asks a person", { runs: [dead()], tried: { commit: COMMIT, tries: 6, ago: PAUSE + 1 } });
    await ask("the ceiling, already asked", { card: { human_ask: "x" }, tried: { commit: COMMIT, tries: 6, ago: 0 } });
    await ask("the ceiling, an empty question", { card: { human_ask: "  " }, tried: { commit: COMMIT, tries: 7, ago: 0 } });
    await ask("the ceiling, a card that left the review", { card: { status: "done" }, tried: { commit: COMMIT, tries: 6, ago: 0 } });
    await ask("within the pause", { runs: [dead()], tried: { commit: COMMIT, tries: 1, ago: PAUSE - 60_000 } });
    await ask("after the pause", { runs: [dead()], tried: { commit: COMMIT, tries: 5, ago: PAUSE + 60_000 } });
    await ask("another commit starts again", { runs: [dead(), dead(2)], tried: { commit: OTHER, tries: 6, ago: 0 } });
    await ask("refused by GitHub", { runs: [dead()], rerun: [false] });
    await ask("one of two refused", { runs: [dead(), dead(2)], rerun: [false, true] });
    await ask("runs that cannot be read", {});
    await ask("jobs that cannot be read", { runs: [dead()], jobs: null });
    await ask("no commit", { card: { delivery_commit: null }, runs: [dead()] });
    await ask("no door", { door: false, runs: [dead()] });
    for (const repo of [null, "", "throw"]) await ask("no repository", { repo, runs: [dead()] });
    for (const name of [null, ""]) await ask("not on GitHub", { name, runs: [dead()] });
    const r = seeded(41);
    for (let i = 0; i < 250; i++) {
      const runs = r.some(3, () => ({ id: 1 + r.int(5), status: r.pick(["completed", "completed", "in_progress"]), conclusion: "failure", path: r.pick([PATH, `${PATH}@main`, ".github/workflows/visual.yml", `${PATH}x`]) }));
      await ask("generated", {
        card: { human_ask: r.pick([null, null, "", "x"]), status: r.pick(["review", "review", "in_progress"]) }, runs: r.chance(0.07) ? undefined : runs, jobs: r.chance(0.05) ? null : { 1: [{ id: 3 }], 2: [] }, rerun: r.some(3, () => r.chance(0.7)),
        tried: r.chance(0.6) ? { commit: r.pick([COMMIT, OTHER]), tries: r.int(8), ago: r.pick([0, PAUSE - 30_000, PAUSE + 30_000]) } : null,
      });
    }
    expect(tally.report()).toEqual(clean);
  }, 300_000);
});
