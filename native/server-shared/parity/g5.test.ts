/**
 * Group g5 (projects, pause, plans, workflow, tabs, profile): Bun's code and
 * the Rust translation on the same inputs, error cases included. What belongs
 * to other cards is faked in Rust with Bun's own answers.
 *
 *   bun test ./parity/g5.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, test, expect, setDefaultTimeout } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import * as keys from "../../../shared/project-keys";
import { projectLabel } from "../../../shared/project-label";
import * as names from "../../../shared/project-name";
import { sortProjectGroups } from "../../../shared/project-order";
import { isGroupingParent } from "../../../shared/grouping-parent";
import * as migrations from "../../../shared/migration-numbers";
import * as spec from "../../../shared/spec-duplicate-ids";
import * as slack from "../../../shared/test-time-slack";
import { isPlanFile } from "../../../shared/plan-file";
import * as planDecision from "../../../shared/plan-decision";
import { PLAN_SOURCE_KINDS } from "../../../shared/plan";
import * as family from "../../../shared/project-family";
import * as workflow from "../../../shared/workflow";
import * as board from "../../../shared/board";
import { commentAuthorLabel } from "../../../shared/comment-author";
import { askClassNeedsPerson, parseAskClass } from "../../../shared/ask-class";
import { parseTabRef, describeTabTarget, buildTabPath } from "../../../shared/tab-link";
import * as scripts from "../../../server/lib/project-scripts";
import * as red from "../../../server/services/red-bounce";
import * as rework from "../../../server/services/rework-notes";
import * as store from "../../../server/services/project-store";
import * as pause from "../../../server/services/project-pause";
import { limitContext, resetLimitContextForTests } from "../../../server/usage/project-limit";
import * as retirement from "../../../server/services/retirement";
import * as profile from "../../../server/services/profile-stats";
import { OLDEST_WORKING_BOARD_SQL, WORKING_TASKS_COUNT_SQL } from "../../../server/lib/task-timer-reads";
import * as resolver from "../../../server/services/project-path-resolver";
import * as tabs from "../../../server/lib/tab-resolver";
import { resolveTaskIdRef } from "../../../server/lib/task-id-prefix";
import { cleanUp, driverWith, dump, home, noise, pair, root, same, stable } from "./g5-kit";

setDefaultTimeout(300_000);
const driver = driverWith({ TZ: "Europe/Rome" });
process.env.TZ = "Europe/Rome";
afterAll(() => {
  driver.stop();
  cleanUp();
});

const PATHS = [
  "/w/alpha", "/w/alpha/", "/w/topics-app", "C:\\Users\\someone\\Projects\\app", "/w/è-città", "/w/emoji-🚀", "/", "",
  "relative/dir", "/w/a.b", "/w/" + "long-name-".repeat(20), "//server/share",
];

describe("names, keys and labels", () => {
  test("constants", async () => {
    await same(driver, "constants.all", [], () => ({
      planApprove: planDecision.PLAN_APPROVE_LABEL, planReject: planDecision.PLAN_REJECT_LABEL, planQuestion: planDecision.PLAN_APPROVAL_QUESTION,
      planSourceKinds: PLAN_SOURCE_KINDS, unknownProject: names.UNKNOWN_PROJECT_NAME, slackEnv: slack.TIME_SLACK_ENV, maxSlack: slack.MAX_TIME_SLACK,
      migrationsDir: migrations.MIGRATIONS_DIR, panesPrefix: keys.PROJECT_PANES_PREFIX, layoutPrefix: keys.PROJECT_LAYOUT_PREFIX,
      rework: [rework.SERVER_RESTART_NOTE, rework.REALIGN_FAILED_NOTE, rework.MERGED_GATE_RED_NOTE, rework.HEAVY_FOUND_LATE_NOTE, rework.DELIVERY_STOPPED_NOTE],
      red: [red.RED_BOUNCE_NOTE, red.NODE_PRE_REVIEW_RED_NOTE, red.SCHEDULED_BOUNCE_NOTE, red.REVIEWER_ANSWER_NOTE, red.MAIN_RED_NOTE, red.INHERITED_RED_WAIT],
      redNumbers: [red.MAX_AUTO_BOUNCES, red.INHERITED_RED_WINDOW_MS],
      manifests: scripts.MANIFESTS, mergeModes: family.MERGE_MODES,
    }));
  });

  test("hashes, labels, unregistered names, plan files", async () => {
    const r = noise(7);
    const atoms = ["a", "B", "-", "_", "/", "\\", ".", " ", "1", "f", "é", "🚀", "0123456789ab", "-4fdd-", "C:", ".claude", "plans", ".md", "\n"];
    const inputs = [...PATHS, "405fbb0d-6fdd-4874-b52d-0123456789ab", "405FBB0D-6FDD-4874-b52d", "quadra-lh40qh", "acme-web-gr9brd", "-abc", "abc-", "name-ABC",
      "/Users/x/.claude/plans/x.md", " C:\\u\\.CLAUDE\\Plans\\Y.MD ", ".claude/plans/.md", "/.claude/plans/a/b.md",
      ...Array.from({ length: 400 }, () => r.text(atoms))];
    for (const s of inputs) {
      await same(driver, "project_keys.project_hash", [s], () => keys.projectHash(s));
      await same(driver, "project_keys.project_panes_key", [s], () => keys.projectPanesKey(s));
      await same(driver, "project_label.project_label", [s, { "quadra-lh40qh": "Quadra" }], () => projectLabel(s, new Map([["quadra-lh40qh", "Quadra"]])));
      await same(driver, "project_name.from_id", [s], () => names.projectNameFromId(s));
      await same(driver, "project_name.unregistered", [s], () => names.unregisteredProjectName(s));
      await same(driver, "plan_file.is_plan_file", [s], () => isPlanFile(s));
    }
  });

  test("project groups keep the order of Intl.Collator", async () => {
    const all = ["a", "A", "á", "ab", "a b", "a-b", "a_b", "a.b", "B", "zeta", "Zed", "é", "e", "f", "Èlan", "_x", "-y", ".env", "1", "10", "2", "(x)", "@z",
      "ß", "ss", "ø", "o", "æ", "ae", "Ω", "я", "漢", "🚀", "", " ", "a ", "ａ", "İ", "i", "ı", "n~", "ñ", "O'Neil", "ONeil"];
    const r = noise(3);
    for (let round = 0; round < 60; round++) {
      const groups = Array.from({ length: 12 }, (_, i) => ({ projectId: r.pick(["p1", "p2", "P1", "é", "z"]) + (i % 4), name: r.pick(all) + r.text(all, 3), waiting: r.next() % 5 === 0 }));
      await same(driver, "project_order.sort", [groups], () => sortProjectGroups(groups, (g) => g.name, (g) => g.waiting));
    }
    const groups = all.map((name) => ({ projectId: "same", name, waiting: false }));
    await same(driver, "project_order.sort", [groups], () => sortProjectGroups(groups, (g) => g.name, (g) => g.waiting));
  });

  test("grouping parents", async () => {
    const r = noise(11);
    for (let i = 0; i < 200; i++) {
      const t = {
        status: r.pick(["backlog", "todo", "done"]), dispatch_attempts: r.pick([null, 0, 1]), in_progress_at: r.pick([null, "x", ""]),
        delivered_by: r.pick([null, "agent"]), delivered_reason: r.pick([null, "parked_children", "other"]), dispatch_state: r.pick([null, "needs_input", "working"]),
      };
      const open = r.pick([0, 1, 3]);
      await same(driver, "grouping_parent.is_grouping_parent", [t, open], () => isGroupingParent(t, open));
    }
  });
});

describe("migration numbers, spec ids, time slack", () => {
  test("migration names and collisions", async () => {
    const r = noise(5);
    const files = ["089-a.sql", "089-b.sql", "89-c.sql", "090-x.sql", "20260812094300-a.sql", "20260812094300-b.sql", "README.md", "draft.sql", "1-.sql",
      "server/db/migrations/089-a.sql", "a\\b\\090-y.sql", " 091-z.sql ", "000001-é.sql", "090-x.SQL", ".gitkeep", "12345678901234567890-q.sql", "7-a\nb.sql"];
    for (let i = 0; i < 200; i++) {
      const branch = Array.from({ length: r.next() % 6 }, () => r.pick(files));
      const base = Array.from({ length: r.next() % 6 }, () => r.pick(files));
      await same(driver, "migration_numbers.file_names", [branch], () => migrations.migrationFileNames(branch));
      await same(driver, "migration_numbers.collisions", [branch, base], () => migrations.findNumberCollisions(branch, base));
    }
  });

  test("requirement headings: read, plan, renumber, rewrite", async () => {
    const r = noise(9);
    const lines = ["### Requirement: CAP-01 — title", "### Requirement: CAP-01 — other", "###  Requirement:CAP-02a -- x", "### Requirement: KANBAN-RT-9 – y 🚀",
      "### Requirement:", "CAP-03 — on the next line", "### Requirement: CAP-100 z", "## Requirement: CAP-01", "see CAP-01 and CAP-010, CAP-01a", "", "   ",
      "### Requirement: A1-7", "@covers CAP-01", "- —", "### Requirement: CAP-99 — t"];
    for (let i = 0; i < 300; i++) {
      const sep = r.pick(["\n", "\n", "\r\n", "\u2028", "\n\n"]);
      const merged = Array.from({ length: r.next() % 8 }, () => r.pick(lines)).join(sep);
      const main = r.pick([null, merged.split(sep).filter(() => r.next() % 2).join("\n"), ""]);
      await same(driver, "spec.read_headings", [merged], () => spec.readHeadings(merged));
      await same(driver, "spec.plan", [merged, main], () => spec.planDuplicateIds(merged, main));
      for (const o of spec.readHeadings(merged).slice(0, 2)) {
        await same(driver, "spec.apply_renumber", [merged, o, "CAP-55"], () => spec.applyRenumber(merged, o, "CAP-55"));
        const owned = [1, 2, 3, 4, 5].filter(() => r.next() % 2);
        const collapsed = [2, 3].filter(() => r.next() % 3 === 0);
        await same(driver, "spec.rewrite", [merged, o.id, "CAP-55", owned, collapsed], () => spec.rewriteIdReferences(merged, o.id, "CAP-55", new Set(owned), new Set(collapsed)));
      }
    }
    for (const [ids, prefix, digits] of [[["CAP-01", "CAP-07b", "X-99"], "CAP", "01"], [["CAP-99"], "CAP", "99"], [[], "Z", "0007"]] as const) {
      await same(driver, "spec.next_free_id", [ids, prefix, digits], () => spec.nextFreeId([...ids], prefix, digits));
    }
  });

  test("time slack", async () => {
    for (const raw of [null, "", " ", "0", "-1", "1", "2.25", "0.25", "3.95", "9", "abc", "1e3", "0x3", "0b11", "0o7", "Infinity", "NaN", "inf", " 2 ", ".5", "5.", "+3", "2,5", "1_0"]) {
      await same(driver, "slack.parse_forced", [raw], () => slack.parseForcedSlack(raw));
      await same(driver, "slack.time_slack", [11, 12, raw], () => slack.timeSlack({ load: 11, cores: 12, forced: raw }));
    }
    for (const [load, cores] of [[0, 8], [-3, 0], [11, 12], [100, 1], [3.3, 4], [6.15, 3], [0.25, 1], [1.05, 1]] as const) {
      await same(driver, "slack.time_slack", [load, cores, null], () => slack.timeSlack({ load, cores }));
      for (const factor of [1, 2.25, 0.05, 1.45, 3.95, 9.999]) {
        await same(driver, "slack.note", [factor, load, cores], () => slack.timeSlackNote(factor, load, cores));
      }
    }
  });
});

describe("project families", () => {
  test("merged boards, links, labels, refusals", async () => {
    const r = noise(13);
    for (let i = 0; i < 300; i++) {
      const rows = Array.from({ length: r.next() % 6 }, (_, n) => ({
        id: `p${n % 5}`, path: r.pick(["/w/a", "/w/a/", "/w/b", "/w/c", "/w/site-modules", "C:\\w\\d\\"]),
        parentId: r.pick([null, null, "p0", "p1", "p2", "ghost", ""]), mergeMode: r.pick(["accorpa", "separa"] as const), archived: r.next() % 5 === 0,
      }));
      const id = board.projectIdForPath(r.pick(["/w/a", "/w/b", "/w/c", "/w/zzz"]));
      await same(driver, "family.merged_board_ids", [rows, id], () => family.mergedBoardIds(rows, id));
      await same(driver, "family.inherited", [rows, id], () => family.inheritedSettingsBoardId(rows, id));
      const links = family.familyLinks(rows);
      await same(driver, "family.links", [rows], () => links);
      await same(driver, "family.parent_map", [links], () => [...family.mergedParentMap(links)]);
      const child = r.pick(["p0", "p1", "ghost"]);
      const parent = r.pick([null, "p0", "p1", "p2", "ghost", ""]);
      await same(driver, "family.refuse", [rows, child, parent], () => family.refuseParent(rows, child, parent));
    }
    const nameOf = new Map([["c", "Child"], ["p", "Parent"]]);
    for (const [id, parents] of [["c", { c: "p" }], ["c", {}], ["x", { x: "" }], ["p", { c: "p" }]] as const) {
      const label = family.projectFamilyLabel(id, new Map(Object.entries(parents)), (k) => nameOf.get(k) ?? "");
      await same(driver, "family.label", [id, parents, Object.fromEntries(nameOf)], () => label);
      await same(driver, "family.format", [label], () => family.formatProjectFamilyLabel(label));
    }
    for (const v of ["accorpa", "separa", "x", "", null, 1]) await same(driver, "family.is_merge_mode", [v], () => family.isMergeMode(v));
  });
});

describe("workflow", () => {
  const fakeBoard = (texts: string[] = [], options: string[][] = []) => {
    const blocks: Record<string, unknown> = {};
    const asksHuman: Record<string, boolean> = {};
    for (const t of texts) {
      const q = board.parseQuestionBlock(t);
      if (!q) continue;
      blocks[t] = q;
      options.push(q.options);
    }
    for (const o of options) asksHuman[JSON.stringify(o)] = board.questionAsksHuman({ options: o });
    return { statuses: board.TASK_STATUSES, land: board.LAND_ACTION_LABEL, revise: board.PLAN_REVISE_LABEL, blocks, asksHuman };
  };

  test("columns, rule parsers and resolution", async () => {
    await same(driver, "workflow.columns", [fakeBoard()], () => workflow.WORKFLOW_COLUMNS);
    const values: unknown[] = [null, true, false, 0, 1, 10, 9, 1440, 1441, 10.5, -1, "", "before", "after", "off", "x", [], {}, ["a", "A ", "b_c-1", "1a"], ["x".repeat(31)],
      Array(21).fill("a"), ["money", "people", "ci", "ui", "money"], [1], { primary: "model-1" }, { primary: "", fallback: "a/b:c.d" }, { primary: "no spaces" }, { primary: 4 },
      { fallback: "x".repeat(81) }, [{ pattern: "client/**", why: "ui" }], [{ pattern: " a ", why: "" }, { pattern: "b" }], [{ pattern: "" }], [{ pattern: "a", why: "w".repeat(81) }],
      [{ pattern: "é".repeat(301) }], [null], ["text"], [{ pattern: 3 }]];
    for (const v of values) {
      await same(driver, "workflow.reviewer_models", [v], () => workflow.parseReviewerModels(v));
      await same(driver, "workflow.ci_phase", [v], () => workflow.parseCiPhase(v));
      await same(driver, "workflow.minutes", [v], () => workflow.parseScheduledReviewMinutes(v));
      await same(driver, "workflow.covers", [v], () => workflow.parseReviewerCovers(v));
      await same(driver, "workflow.person_paths", [v], () => workflow.parsePersonPaths(v));
    }
    await same(driver, "workflow.effective_covers", [["money", "ui", "ci"]], () => workflow.effectiveReviewerCovers(["money", "ui", "ci"]));
    const r = noise(17);
    const row = () => r.pick([null, {
      ciPhase: r.pick([null, true, false, "after", "bad"]), scheduledReviewMinutes: r.pick([null, 0, 5, 30]), reviewerModels: r.pick([null, { primary: "m1" }, { fallback: "m2" }, { primary: "bad model" }]),
      reviewerCovers: r.pick([null, [], ["ui"], "x"]), personPaths: r.pick([null, [], [{ pattern: "a", why: "b" }]]),
    }]);
    for (let i = 0; i < 300; i++) {
      const project = row();
      const global = row();
      await same(driver, "workflow.rules", [project, global], () => workflow.resolveWorkflowRules({ project, global }));
    }
    for (const status of ["review", "done", "todo"]) {
      for (const stage of [null, "ci", "other", ""]) await same(driver, "workflow.awaits_human", [status, stage], () => workflow.awaitsHuman({ status, stage }));
    }
    for (const [has, alias] of [[true, ""], [true, "t"], [false, ""], [false, "t"]] as const) {
      await same(driver, "workflow.awaits_human_sql", [has, alias], () => workflow.awaitsHumanSql(has, alias));
    }
  });

  const TEXTS = ["Ok?", "ok", "Landa su main (consigliata) o cosa cambiare", "Ok a landare a CI verde?", "Il testo va bene? Ok?", "Ho spostato la retention a 90 giorni, va bene?",
    "Costo del piano: ok", "Guarda lo screenshot", "guardare", "È pubblico?", "PUBBLICO", "uiè", "éui", "a pagamento", "non reversibile", "decide lui", "dati di persone", "real people",
    "cost", "ricostruire", "clienti", "persona", "", "   ", "?", "... ?", "Approvo, procedo", "ux.", "UI", "Kelvin K", "ſpend"];

  test("approval words and who a question is for", async () => {
    const fake = { ...fakeBoard(), classes: {} as Record<string, boolean | null> };
    for (const cls of [null, "money", "system", "ui", "nonsense", "public", "people"]) {
      const parsed = parseAskClass(cls);
      fake.classes[cls ?? ""] = parsed ? askClassNeedsPerson(parsed) : null;
    }
    for (const t of TEXTS) {
      await same(driver, "workflow.asks_only_approval", [t, fake], () => workflow.asksOnlyApproval(t));
      for (const cls of [null, "money", "system", "ui", "nonsense"]) {
        await same(driver, "workflow.ask_needs_person", [t, cls, fake], () => workflow.askNeedsPerson(t, cls));
      }
    }
    const optionSets = [[], ["Landa su main"], ["Landa su main (consigliata)", "Da rivedere"], ["Landa su main a CI verde", "cosa cambiare"], ["Landa su main", "Sposta a 90 giorni"],
      ["Da rivedere"], ["cosa cambiare nel testo"], ["Sì", "No"]];
    for (const options of optionSets) {
      for (const question of TEXTS) {
        const q = { question, options };
        await same(driver, "workflow.is_approval_only", [q, fake], () => workflow.isApprovalOnly(q));
      }
    }
  });

  test("the measured questions of shared/workflow.test.ts", async () => {
    const source = readFileSync(join(import.meta.dir, "../../../shared/workflow.test.ts"), "utf8");
    // Every question and option written in that file, read from it.
    const blocks = [...source.matchAll(/q\(("(?:[^"\\]|\\.)*")((?:, "(?:[^"\\]|\\.)*")*)\)/g)].map((m) => JSON.parse(`[${m[1]}${m[2]}]`) as string[]);
    const loose = [...source.matchAll(/^    ("(?:[^"\\]|\\.)*"),$/gm)].map((m) => JSON.parse(m[1]!) as string);
    expect(blocks.length).toBeGreaterThan(10);
    expect(loose.length).toBeGreaterThan(3);
    const fake = fakeBoard();
    for (const [question, ...options] of blocks) {
      const q = { question: question!, options };
      await same(driver, "workflow.is_approval_only", [q, fake], () => workflow.isApprovalOnly(q));
    }
    for (const t of [...loose, "Landa su main a CI verde (consigliata)?", "Va bene così? Rispondi «ok» o dimmi cosa cambiare.", ""]) {
      await same(driver, "workflow.asks_only_approval", [t, fake], () => workflow.asksOnlyApproval(t));
    }
  });

  test("the question an agent left in a thread", async () => {
    const r = noise(19);
    const contents = ["plain words", "```question\nQuale colore?\n- rosso\n- blu\n```", "```question\nOk?\n- Landa su main\n```", "```question\nOk?\n```", "```question Which one? - a - b```", "```question\nLandiamo?\n- Landa su main\n- Da rivedere\n```"];
    const authors = [null, "user", "system", "dispatcher", "verifier", "agent", "guest", "Claude (topic)", "topics-app"];
    const authorKinds = Object.fromEntries(authors.map((a) => [a ?? "", commentAuthorLabel(a).kind]));
    const fake = { ...fakeBoard(contents), authorKinds };
    for (let i = 0; i < 300; i++) {
      const comments = Array.from({ length: r.next() % 5 }, () => ({ author: r.pick(authors), content: r.pick(contents), kind: r.pick([null, "comment", "status", "service", "delivery"]) }));
      await same(driver, "workflow.agent_ask", [comments, fake], () => workflow.agentAskInThread(comments));
    }
  });
});

describe("red bounce", () => {
  const contents = [red.RED_BOUNCE_NOTE + " (giro 1)", red.NODE_PRE_REVIEW_RED_NOTE, red.SCHEDULED_BOUNCE_NOTE, red.REVIEWER_ANSWER_NOTE, red.MAIN_RED_NOTE + " x",
    "review→in_progress", "todo→review", "review→review · why", "ciao", ""];
  const events = Object.fromEntries(contents.map((c) => [c, board.parseStatusEvent(c)]).filter(([, e]) => e));
  const fake = { humanAuthor: board.HUMAN_AUTHOR, events };

  test("counting rounds in a thread", async () => {
    const r = noise(23);
    for (let i = 0; i < 500; i++) {
      const comments = Array.from({ length: r.next() % 8 }, () => ({
        author: r.pick([null, "user", "system", "agent"]), kind: r.pick([null, "comment", "status"]), origin: r.pick([null, "api", "mcp", "web"]), content: r.pick(contents),
      }));
      await same(driver, "red.node_bounces", [comments, fake], () => red.nodePreReviewBounces(comments));
      await same(driver, "red.reopened", [comments, fake], () => red.reopenedByMainRed(comments));
      await same(driver, "red.bounces", [comments, fake], () => red.bouncesSinceHuman(comments));
      if (comments[0]) await same(driver, "red.person_word", [comments[0], fake], () => red.isPersonWord(comments[0]!));
      const card = {
        status: r.pick(["review", "review", "todo"]), archived: r.next() % 8 === 0, checksState: r.pick(["fail", "fail", "pass", null]),
        checksCommit: r.pick([null, "", "abcdef0123", "abcdef0", "abcde", "ffffffff"]), deliveryCommit: r.pick([null, "abcdef0123456789", "abcdef0", ""]),
        humanAsk: r.pick([null, "", "  ", "?"]), failedCheck: r.pick([null, "realign", "unit-ci"]),
      };
      const turnLive = r.next() % 4 === 0;
      await same(driver, "red.verdict", [card, comments, turnLive, fake], () => red.redBounceVerdict(card, comments, { turnLive }));
    }
  });

  test("messages and inherited reds", async () => {
    for (const s of contents) await same(driver, "red.is_send_back", [s], () => red.isSystemSendBack(s));
    const long = "  riga " + "é".repeat(196) + "🚀🚀\nseconda  ";
    for (const text of ["", " a\nb ", long, "uno"]) {
      await same(driver, "red.node_red_message", [2, text], () => red.nodePreReviewRedMessage(2, text));
      // Half a surrogate pair cannot exist in Rust: the cut is compared off that edge.
      if (text !== long) await same(driver, "red.node_exhausted", ["mac", text], () => red.nodePreReviewExhaustedReason("mac", text));
      await same(driver, "red.scheduled", [1, text], () => red.scheduledBounceMessage(1, text));
      await same(driver, "red.exhausted", [4, text], () => red.redExhaustedMessage(4, text));
      await same(driver, "red.no_outcome", ["0123456789abcdef", 3], () => red.noOutcomeMessage("0123456789abcdef", 3));
      for (const lines of [[], ["(fail) a", "(fail) b"]]) await same(driver, "red.bounce_message", [2, text, lines], () => red.redBounceMessage(2, text, lines));
    }
    for (const v of [null, "", red.INHERITED_RED_WAIT + "unit-ci", "altro"]) await same(driver, "red.inherited_check", [v], () => red.inheritedRedCheck(v));
    const checks = ["unit-ci", "test:touched:review", "e2e-ci", "gates-ci", "gates:fast", "lint", "unit"];
    const jobs = ["unit", "e2e", "e2e (3)", "e2e ()", "e2e (x)", "gates", "gates-2", "gates-", "lint", "unit-2"];
    for (const c of checks) for (const j of jobs) await same(driver, "red.main_shows", [c, [j]], () => red.mainShowsCheckRed(c, [j]));
    const r = noise(29);
    for (let i = 0; i < 200; i++) {
      const failed = Array.from({ length: r.next() % 3 }, () => r.pick(checks));
      const main = Array.from({ length: r.next() % 3 }, () => r.pick(jobs));
      const others = Object.fromEntries(checks.map((c) => [c, r.next() % 4]));
      await same(driver, "red.inherited", [failed, main, others], () => red.inheritedRed(failed, main, (c) => others[c]!));
    }
  });
});

describe("project scripts", () => {
  const PARSERS = {
    makefile: scripts.parseMakefileTargets, strip_json: scripts.stripJsonComments, just: scripts.parseJustRecipes, taskfile: scripts.parseTaskfileTasks,
    package: scripts.parsePackageScripts, deno: scripts.parseDenoTasks, composer: scripts.parseComposerScripts, pyproject: scripts.parsePyprojectTasks,
    toml: (s: string) => {
      const t = scripts.parseTomlTables(s);
      return { tables: [...t.tables].map(([n, m]) => [n, [...m]]), arrays: [...t.arrays].map(([n, l]) => [n, l.map((m) => [...m])]) };
    },
  };

  test("makefile, just, taskfile, toml on noise and known traps", async () => {
    const r = noise(31);
    const atoms = ["a", "b", "build", " ", "  ", "\t", ":", "::", "=", ":=", "?=", "+=", "#", "\n", "\n", "\n", "\r\n", "\r", ".", "%", "$", "@", "-", "_", "\"", "'", "[", "]",
      "[[", "]]", "{", "}", "tasks:", "tool.poe.tasks", "bin", "name", "cmd", "package", ",", "é", "\u00a0", "\u2028", "1", "x = \"y\""];
    const fixed = [
      "a b c: dep\n.PHONY: a\nVAR := 1\n%.o: %.c\ninstall:: build\n\trecipe: no\nX ?= 2\nobj::=3\nfoo: # c\r\nbar := x # y\r\n",
      "version := \"1\"\n@quiet arg='x':\n  body:\nbuild target: dep\nalias b := build\nbuild:\n",
      "version: '3'\ntasks:\n  build:\n    cmds:\n      - go build\n  test: go test\n  lint:\r\n# c\nvars:\n  X: 1\n",
      "[package]\nname = \"p\" # c\n[[bin]]\nname = 'b1'\n[[bin]]\nname = b2\n[tool.taskipy.tasks]\nt = { cmd = \"pytest\", help = \"x\" }\n\"q\" = \"v\"\nu = {a=1}\n[tool.pdm.scripts]\n_ = \"x\"\ns = 'run'\n[package]\n",
    ];
    const inputs = [...fixed, ...Array.from({ length: 1500 }, () => r.text(atoms, 24))];
    for (const s of inputs) {
      for (const kind of ["makefile", "just", "taskfile", "toml", "pyproject"] as const) {
        await same(driver, `scripts.${kind}`, [s], () => PARSERS[kind](s));
      }
      const main = r.next() % 2 === 0;
      await same(driver, "scripts.cargo", [s, main], () => scripts.parseCargoBins(s, main));
    }
  });

  test("the manifests of the Bun tests", async () => {
    const make = "# c\nCC := gcc\nFLAGS = -O2\n.PHONY: test lint aiuto\n\naiuto:\n\t@echo \"aiuto\"\n\ntest: build\n\t@echo\n\nbuild:\n\t@echo\n\nlint:\n\t@echo\n\n%.o: %.c\n\t$(CC) -c $<\n\n.SUFFIXES:\n\ninstall:: build\n\t@echo\n\nVAR := non:un:target\n";
    for (const s of [make, "A ?= x:y\nB += z:w\nC = q:r\n", "t:\n\tssh host:/path\n\tfoo: bar\n"]) await same(driver, "scripts.makefile", [s], () => scripts.parseMakefileTargets(s));
    for (const s of ["versione := \"1.0\"\n# c\n\nbuild:\n    cargo build\n\ntest filtro=\"\":\n    cargo test {{filtro}}\n\n@zitto:\n    echo\n", "a:\n    b:\n    c: d\n"]) await same(driver, "scripts.just", [s], () => scripts.parseJustRecipes(s));
    for (const s of ["version: '3'\n\ntasks:\n  build:\n    cmds:\n      - go build\n  test:\n    cmds:\n      - go test ./...\n", "tasks:\n  a:\n    desc: x\n    cmds:\n      - echo\n", "tasks:\n  a:\n    cmds: []\nvars:\n  b: 1\n"]) {
      await same(driver, "scripts.taskfile", [s], () => scripts.parseTaskfileTasks(s));
    }
    const py = "[tool.taskipy.tasks]\ntest = \"pytest\"\n\n[tool.pdm.scripts]\n_.env = \"x\"\nlint = \"ruff check\"\nprova = { cmd = \"pytest -q\" }\n\n[tool.poe.tasks]\nfmt = \"black .\"\n\n[tool.hatch.envs.default.scripts]\ncov = \"pytest --cov\"\n[project.scripts]\nmio = \"p:main\"\n[tool.poetry.scripts]\naltro = \"p:a\"\n";
    await same(driver, "scripts.pyproject", [py], () => scripts.parsePyprojectTasks(py));
    const cargo = "[package]\nname = \"esempio\"\nversion = \"0.1.0\"\n\n[[bin]]\nname = \"server\"\npath = \"src/bin/server.rs\"\n\n[[bin]]\nname = \"cli\"\n\n[dependencies]\n";
    for (const main of [true, false]) await same(driver, "scripts.cargo", [cargo, main], () => scripts.parseCargoBins(cargo, main));
    const deno = "{\n  // i task\n  \"tasks\": {\n    \"dev\": \"deno run --watch main.ts\",\n    \"build\": { \"command\": \"deno compile main.ts\" }\n  },\n  \"imports\": { \"std/\": \"https://deno.land/std/\" }\n}\n";
    await same(driver, "scripts.deno", [deno], () => scripts.parseDenoTasks(deno));
  });

  test("JSON manifests", async () => {
    const texts = ["", "null", "1", "[]", "{}", "{bad", "{\"scripts\":null}", "{\"scripts\":\"x\"}", "{\"scripts\":[\"a\",\"b\"]}", "{\"scripts\":{\"b\":\"2\",\"10\":\"x\",\"2\":\"y\",\"a\":1,\"c\":[\"d\",null,{}],\"b\":\"3\"}}",
      "// c\n{ /* c */ \"tasks\": { \"a\": \"echo // no\", \"b\": { \"command\": 5 }, \"c\": null, \"d\": { \"command\": [\"x\"] }, \"e\": 7, },\n}", "{\"tasks\":[1]}", "\ufeff{}",
      "{\"scripts\":{\"x\":\"\\ud800\"}}", "{\"scripts\":{\"y\":true,\"z\":1.5e21,\"w\":{\"a\":1}}}", "{\"a\":\"\\\"//\"} // end", "{\"a\":1,/*}", "[1,2,]"];
    for (const s of texts) {
      for (const kind of ["strip_json", "package", "deno", "composer"] as const) {
        const answer = scripts[kind === "strip_json" ? "stripJsonComments" : kind === "package" ? "parsePackageScripts" : kind === "deno" ? "parseDenoTasks" : "parseComposerScripts"];
        // A lone surrogate is U+FFFD on the Rust side.
        if (s.includes("\\ud800") && kind !== "strip_json") continue;
        await same(driver, `scripts.${kind}`, [s], () => answer(s));
      }
    }
  });

  test("detection over a real folder, and the package manager", async () => {
    const dir = join(root, "scripts-project");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, ".topics"), { recursive: true });
    const files: Record<string, string> = {
      "package.json": "{\"scripts\":{\"test\":\"bun test\",\"build\":\"x\"}}", "Makefile": "test: a\n", "Cargo.toml": "[package]\nname=\"p\"\n[[bin]]\nname=\"q\"\n",
      "src/main.rs": "", "pyproject.toml": "[tool.poe.tasks]\nx = \"y\"\n", "deno.jsonc": "{\"tasks\":{\"d\":\"e\"}}", "composer.json": "{\"scripts\":{\"c\":[\"a\",\"b\"]}}",
      "Justfile": "j:\n", "Taskfile.yaml": "tasks:\n  t: x\n", ".topics/worktree.json": "{\"run\":{\"command\":\"go\",\"args\":[\"a b\",\"c\"]}}", "bun.lock": "",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const check = async () => {
      await same(driver, "scripts.detect", [dir], () => scripts.detectScripts(dir));
      for (const key of ["test", "Makefile#test", "nope", "run", "run q"]) await same(driver, "scripts.resolve", [dir, key], () => scripts.resolveScript(scripts.detectScripts(dir), key));
      await same(driver, "scripts.manager", [dir], () => scripts.packageManagerFor(dir));
      await same(driver, "scripts.install_argv", [dir], () => scripts.installArgv(dir));
      await same(driver, "scripts.run_argv", [dir, ["t", "--x"]], () => scripts.runScriptArgv(dir, ["t", "--x"]));
      for (const there of [true, false]) await same(driver, "scripts.missing", [dir, there], () => scripts.missingPackageManager(dir, () => (there ? "/bin/pm" : null)));
    };
    await check();
    rmSync(join(dir, "bun.lock"));
    for (const lock of ["pnpm-lock.yaml", "yarn.lock", "bun.lockb"]) {
      writeFileSync(join(dir, lock), "");
      await check();
      rmSync(join(dir, lock));
    }
    for (const config of ["{bad", "null", "{\"run\":{\"command\":\" \",\"args\":[]}}", "{\"run\":{\"command\":\"a\",\"args\":[1]}}", "{\"run\":{\"command\":\"a\"}}"]) {
      writeFileSync(join(dir, ".topics/worktree.json"), config);
      await check();
    }
    await same(driver, "scripts.detect", [join(root, "nowhere")], () => scripts.detectScripts(join(root, "nowhere")));
    for (const cmd of ["sh", "no-such-tool-g5"]) await same(driver, "scripts.which", [cmd], () => Bun.which(cmd) !== null);
  });
});

describe("project store: results and rows", () => {
  const tables = ["projects", "worktrees"];
  type Op = [string, ...unknown[]];

  /** Runs one operation on both copies and compares answers and rows. */
  async function both(p: ReturnType<typeof pair>, ids: { bun: string[]; rust: string[] }, [op, ...args]: Op) {
    const s = store.createProjectStore(p.bun);
    const real = (list: string[], v: unknown) => JSON.parse(JSON.stringify(v ?? null).replace(/\$(\d+)/g, (_, n) => list[Number(n)] ?? `missing-${n}`));
    const a = args.map((v) => real(ids.bun, v));
    const methods: Record<string, () => unknown> = {
      create: () => s.create(a[0]), get: () => s.get(a[0]), get_by_slug: () => s.getBySlug(a[0]), get_by_path: () => s.getByPath(a[0]),
      list: () => s.list(a[0] === null ? undefined : { archived: a[0] }), family_rows: () => s.familyRows(), update: () => s.update(a[0], a[1]),
      set_family: () => s.setFamily(a[0], a[1]), archive: () => s.archive(a[0]), restore: () => s.restore(a[0]), delete: () => s.delete(a[0]),
    };
    let expected: any;
    try {
      expected = { ok: methods[op]!() ?? null };
    } catch (err) {
      expected = { error: (err as Error).message };
    }
    const got: any = await driver.call(`store.${op}`, p.rustPath, ...args.map((v) => real(ids.rust, v)));
    if (op === "create" && expected.ok && got.ok) {
      ids.bun.push(expected.ok.id);
      ids.rust.push(got.ok.id);
    }
    // Rows updated within one millisecond have no order of their own.
    const order = (x: any) => (Array.isArray(x.ok) ? { ok: [...x.ok].sort((m: any, n: any) => String(m.path).localeCompare(n.path)) } : x);
    expect({ op, args, answer: stable(order(got)) }).toEqual({ op, args, answer: stable(order(JSON.parse(JSON.stringify(expected)))) });
    expect(dump(p.rustPath, tables)).toEqual(dump(p.bunPath, tables));
  }

  test("slugify", async () => {
    const s = store.createProjectStore(pair().bun);
    for (const name of ["Example project", "  --A__B--  ", "Città Èlan ﬁ ① Ａ", "", "!!!", "İstanbul", "ΟΔΟΣ", "x".repeat(63) + " y", "a".repeat(80), "🚀 go", "½ n°"]) {
      await same(driver, "store.slugify", [name], () => s.slugify(name));
    }
  });

  test("create, update, family, archive, delete and their refusals", async () => {
    const p = pair();
    const ids = { bun: [] as string[], rust: [] as string[] };
    const ops: Op[] = [
      ["create", { name: "shop", slug: "shop", path: "/w/shop" }],
      ["create", { name: "shop-modules", slug: "shop-modules", path: "/w/shop-modules", color: "#fff", icon: "i", orgId: null, ownerPersonId: null }],
      ["create", { name: "again", slug: "shop", path: "/w/other" }],
      ["create", { name: null, slug: "n", path: "/w/n" }],
      ["create", { name: "n", slug: "n", path: null }],
      ["create", { name: "third", slug: "third", path: "/w/third" }],
      ["get", "$0"], ["get", "ghost"], ["get_by_slug", "shop"], ["get_by_path", "/w/shop-modules"], ["get_by_path", "/nope"],
      ["update", "ghost", { name: "x" }],
      ["update", "$0", {}],
      ["update", "$0", { name: "Shop", color: "#000", icon: "x", incognito: true, publishMode: "none", channelChat: "chat-1" }],
      ["update", "$0", { color: null, icon: null, incognito: false, channelChat: null, publishMode: "publish-script" }],
      ["update", "$0", { publishMode: "bogus" }],
      ["set_family", "$1", { parentId: "$0" }], ["set_family", "$1", { mergeMode: "separa" }], ["set_family", "$1", { parentId: null }],
      ["set_family", "$1", { parentId: "$0" }], ["set_family", "$2", { parentId: "$1" }], ["set_family", "$0", { parentId: "$2" }],
      ["set_family", "$0", { parentId: "$0" }], ["set_family", "$0", { parentId: "ghost" }], ["set_family", "$0", { parentId: "" }], ["set_family", "ghost", { mergeMode: "separa" }],
      ["set_family", "$1", { parentId: null, mergeMode: "accorpa" }], ["set_family", "$1", { parentId: "$0", mergeMode: "nonsense" }], ["set_family", "$2", {}],
      ["family_rows"], ["list", null], ["list", true], ["list", false],
      ["archive", "$2"], ["list", true], ["restore", "$2"], ["archive", "ghost"],
      ["delete", "$0"], ["get", "$1"], ["delete", "ghost"],
    ];
    for (const op of ops) await both(p, ids, op);
  });

  test("a project with worktrees cannot be deleted", async () => {
    const p = pair((db) => {
      db.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', '/w/p', 'x', 'x')");
      db.run("PRAGMA foreign_keys = OFF");
      const cols = db.query("PRAGMA table_info(worktrees)").all() as Array<{ name: string; notnull: number; dflt_value: unknown; type: string }>;
      const need = cols.filter((c) => c.name === "id" || c.name === "project_id" || (c.notnull && c.dflt_value === null));
      db.run(`INSERT INTO worktrees (${need.map((c) => c.name)}) VALUES (${need.map((c) => (c.name === "project_id" ? "'p'" : c.name === "status" ? "'ready'" : c.name === "mode" ? "'branch'" : c.name === "branch_name" ? "'b'" : c.type === "INTEGER" ? "0" : `'${c.name}'`))})`);
    });
    await both(p, { bun: [], rust: [] }, ["delete", "p"]);
  });
});

describe("project pause: results and rows", () => {
  const T0 = 1_700_000_000_000;

  function fakeLimits(db: Database, now: number) {
    resetLimitContextForTests();
    const ctx = limitContext(db, now);
    return { ctx: { value: ctx.defaults.value, unit: ctx.defaults.unit, noDefault: [...(ctx.noDefault ?? [])] } };
  }

  test("pure state and local midnight, across time zones", async () => {
    // Not America/Havana: the system's tzdata and the one inside Bun disagree on its rules.
    for (const zone of ["Europe/Rome", "America/Santiago", "Asia/Beirut", "Asia/Kathmandu", "UTC"]) {
      const d = driverWith({ TZ: zone });
      process.env.TZ = zone;
      for (let day = 0; day < 380; day += 1) {
        const now = Date.UTC(2026, 0, 1, 15, 30) + day * 86_400_000;
        await same(d, "pause.midnight", [now], () => pause.nextLocalMidnight(now));
      }
      d.stop();
    }
    process.env.TZ = "Europe/Rome";
    const r = noise(37);
    for (let i = 0; i < 300; i++) {
      const row = r.pick([null, {
        projectId: "p", limit24hPct: r.pick([null, 10]), limitNone: r.next() % 3 === 0, limitUnit: r.pick([null, "pct", "currency", "bad"]),
        pausedAt: r.pick([null, "", "x"]), continuedUntilPct: r.pick([null, 20.4]), holdUntil: r.pick([null, T0 - 1, T0 + 5]),
      }]);
      const points = r.pick([null, 0, 9.9, 10, 10.4, 15, 20.4, 90]);
      const ctx = r.pick([null, { value: 10, unit: "pct", noDefault: [] }, { value: 5, unit: "currency", noDefault: ["p"] }]);
      const bunCtx = ctx ? { defaults: { value: ctx.value, unit: ctx.unit as "pct" }, noDefault: new Set(ctx.noDefault) } : undefined;
      const rustCtx = ctx ? { default_value: ctx.value, default_unit: ctx.unit, no_default: ctx.noDefault } : null;
      await same(driver, "pause.state", [row, points, T0, rustCtx, {}], () => pause.pauseState(row, points, T0, bunCtx));
      await same(driver, "pause.paused_now", [row, T0], () => pause.isPausedNow(row, T0));
    }
  });

  test("sequences of writes, the same rows", async () => {
    const r = noise(41);
    for (let round = 0; round < 25; round++) {
      const p = pair((db) => {
        if (r.next() % 3 !== 0) db.run("INSERT INTO project_quota (project_id, limit_24h_pct, updated_at) VALUES ('p', 10, 'x')");
        if (r.next() % 4 === 0) db.run("INSERT OR REPLACE INTO project_quota (project_id, limit_24h_pct, limit_unit, updated_at) VALUES ('p', 200, 'currency', 'x')");
        if (r.next() % 3 === 0) db.run("UPDATE app_settings SET quota_default_limit = 5, quota_default_unit = 'currency' WHERE id = 1");
      });
      let now = T0;
      for (let step = 0; step < 14; step++) {
        now += r.pick([1000, 3_600_000, 86_400_000]);
        const points = r.pick([null, 0, 2, 10.4, 30, 500]);
        const fake = fakeLimits(p.bun, now);
        const op = r.pick(["open", "reconcile", "continue", "until_tomorrow", "set_limit", "info", "is_paused", "read"]);
        const real = Date.now;
        const grace = r.pick([null, 0, -1, 7.5]);
        const limit = r.pick([null, 1, 25.5, 100]);
        let args: unknown[];
        let run: () => unknown;
        switch (op) {
          case "open": args = [p.rustPath, "p", points, now, fake]; run = () => pause.openPauseIfNeeded(p.bun, "p", points, now); break;
          case "reconcile": args = [p.rustPath, "p", points, now, fake]; run = () => pause.reconcilePause(p.bun, "p", points, now); break;
          case "continue": args = [p.rustPath, "p", points, grace, fake]; run = () => pause.continueProject(p.bun, "p", points, grace); break;
          case "until_tomorrow": args = [p.rustPath, "p", now]; run = () => pause.pauseUntilTomorrow(p.bun, "p", now); break;
          case "set_limit": args = [p.rustPath, "p", limit]; run = () => pause.setProjectLimit(p.bun, "p", limit); break;
          case "info": args = [p.rustPath, "p", points, now, fake]; run = () => pause.projectPauseInfo(p.bun, "p", points, now); break;
          case "is_paused": args = [p.rustPath, r.pick(["p", "q", null, ""]), now]; run = () => pause.projectIsPaused(p.bun, args[1] as string | null, now); break;
          default: args = [p.rustPath, "p"]; run = () => pause.readProjectQuotaRow(p.bun, "p");
        }
        await same(driver, `pause.${op}`, args, run);
        expect(Date.now).toBe(real);
        expect(dump(p.rustPath, ["project_quota"])).toEqual(dump(p.bunPath, ["project_quota"]));
      }
    }
  });

  test("a missing table fails open, and a write says why", async () => {
    const p = pair((db) => db.run("DROP TABLE project_quota"));
    await same(driver, "pause.is_paused", [p.rustPath, "p", T0], () => pause.projectIsPaused(p.bun, "p", T0));
    await same(driver, "pause.info", [p.rustPath, "p", 5, T0, fakeLimits(p.bun, T0)], () => pause.projectPauseInfo(p.bun, "p", 5, T0));
    await same(driver, "pause.read", [p.rustPath, "p"], () => pause.readProjectQuotaRow(p.bun, "p"));
    await same(driver, "pause.set_limit", [p.rustPath, "p", 5], () => pause.setProjectLimit(p.bun, "p", 5));
  });
});

const insertTopic = (db: Database, id: string, over: Record<string, unknown> = {}) => insert(db, "topics", { id, name: id, slug: id, session_key: `sk-${id}`, created_at: "2026-01-01", updated_at: "2026-01-01", ...over });
const insertTerminal = (db: Database, id: string, over: Record<string, unknown> = {}) => insert(db, "terminal_sessions", { id, name: `term ${id}`, cwd: "/w", type: "shell", created_at: "2026-01-01", ...over });
function insert(db: Database, table: string, values: Record<string, unknown>) {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number; dflt_value: unknown; type: string }>;
  const row = { ...values };
  for (const c of columns) if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.type.includes("INT") ? 0 : "x";
  db.run(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`, Object.values(row) as never[]);
}

describe("retirement: results and rows", () => {
  const tables = ["retirements"];
  const seed = (db: Database) => {
    db.run("PRAGMA foreign_keys = OFF");
    insertTopic(db, "open");
    insertTopic(db, "archived", { archived: 1 });
    insertTopic(db, "retired-open", { name: "still on screen", project_path: "/w/p" });
    insertTopic(db, "both", { archived: 1 });
    insertTopic(db, "keeper");
    insertTerminal(db, "t-open", { topic_id: "open" });
    insertTerminal(db, "t-gone");
    for (const [kind, id] of [["topic", "retired-open"], ["topic", "both"], ["topic", "keeper"], ["terminal", "t-gone"], ["pane", "old-pane"]]) {
      db.run("INSERT INTO retirements (kind, ref_id, retired_at) VALUES (?, ?, '2026-01-01')", [kind!, id!]);
    }
  };

  function bunDeps(config: any, calls: string[], db: Database): retirement.ReconcileDeps {
    const call = (what: string, id: string, fails: string) => {
      calls.push(`${what} ${id}`);
      if (config[fails]?.includes(id)) throw new Error("boom");
    };
    return {
      archiveTopic: (id, reason) => call(`archive:${reason}`, id, "failArchive"),
      shouldRetireTopic: (id) => !config.protected?.includes(id),
      tabCloseArchives: () => config.closeArchives ?? true,
      restoreTopic: (id) => call("restore", id, "failRestore"),
      retireTerminal: (id) => call("terminal", id, "failTerminal"),
    };
  }

  test("record, clear, ids and the inventory", async () => {
    const p = pair(seed);
    const steps: Array<[string, unknown[], () => unknown]> = [
      ["record", ["topic", "x", "2026-02-02T00:00:00.000Z", "tab-close"], () => retirement.recordRetirement(p.bun, "topic", "x", "2026-02-02T00:00:00.000Z", "tab-close")],
      ["record", ["topic", "x", null, null], () => retirement.recordRetirement(p.bun, "topic", "x")],
      ["record", ["pane", "y", null, null], () => retirement.recordRetirement(p.bun, "pane", "y")],
      ["record", ["pane", "", null, null], () => retirement.recordRetirement(p.bun, "pane", "")],
      ["record", ["bogus", "z", null, null], () => retirement.recordRetirement(p.bun, "bogus" as never, "z")],
      ["clear", ["topic", "x"], () => retirement.clearRetirement(p.bun, "topic", "x")],
      ["clear", ["topic", "x"], () => retirement.clearRetirement(p.bun, "topic", "x")],
      ["clear", ["topic", ""], () => retirement.clearRetirement(p.bun, "topic", "")],
      ["ids", ["topic"], () => [...retirement.retiredIds(p.bun, "topic")]],
      ["list_open", [], () => retirement.listOpen(p.bun)],
    ];
    for (const [op, args, run] of steps) {
      await same(driver, `retirement.${op}`, [p.rustPath, ...args], run);
      expect(dump(p.rustPath, tables)).toEqual(dump(p.bunPath, tables));
    }
  });

  const CONFIGS = [{}, { closeArchives: false }, { protected: ["keeper", "archived"] }, { failArchive: ["retired-open", "open"], failTerminal: ["t-gone", "t-open"] }, { protected: ["both", "archived"], failRestore: ["archived"] }];

  test("reconcile", async () => {
    for (const config of CONFIGS) {
      const p = pair(seed);
      for (let round = 0; round < 2; round++) {
        const calls: string[] = [];
        await same(driver, "retirement.reconcile", [p.rustPath, config], () => ({ result: retirement.reconcile(p.bun, bunDeps(config, calls, p.bun)), calls }));
        expect(dump(p.rustPath, tables)).toEqual(dump(p.bunPath, tables));
      }
    }
  });

  test("the cascade of a closed tab", async () => {
    const cascade = {
      reopen: [{ paneId: "old-pane", topicId: "retired-open", terminalSessionId: "t-gone" }, { paneId: "never" }],
      retire: [
        { paneId: "a", topicId: "open", terminalSessionId: null, closedAt: 1_700_000_000_000 },
        { paneId: "b", topicId: "keeper", terminalSessionId: "t-open", closedAt: 1_700_000_000_123.7 },
        { paneId: "a", topicId: "open", closedAt: 1 },
        { paneId: "c", topicId: "", terminalSessionId: "", closedAt: 0 },
      ],
    };
    const bad = { reopen: [], retire: [{ paneId: "d", closedAt: null }, { paneId: "e", closedAt: 9e15 }] };
    for (const config of CONFIGS) {
      for (const input of [cascade, { reopen: [], retire: [{ paneId: "e", closedAt: 9e15 }] }]) {
        const p = pair(seed);
        for (let round = 0; round < 2; round++) {
          const calls: string[] = [];
          const expected = (await (async () => {
            try {
              return { ok: { result: retirement.applyPaneCascade(p.bun, bunDeps(config, calls, p.bun), input as never), calls: calls.filter((c) => !c.startsWith("tombstoned")) } };
            } catch (err) {
              return { ok: { error: (err as Error).message } };
            }
          })()) as any;
          const got: any = await driver.call("retirement.apply", p.rustPath, input, config);
          if (expected.ok.error) expect(got.error).toBe(expected.ok.error);
          // The tombstone goes to the attention card: Rust records it, Bun calls it directly.
          else expect({ ...got.ok, calls: got.ok.calls.filter((c: string) => !c.startsWith("tombstoned")) }).toEqual(expected.ok);
          expect(dump(p.rustPath, tables)).toEqual(dump(p.bunPath, tables));
        }
      }
    }
    expect(bad.retire.length).toBe(2);
  });

  test("a missing table says the same words", async () => {
    const p = pair((db) => db.run("DROP TABLE retirements"));
    await same(driver, "retirement.list_open", [p.rustPath], () => retirement.listOpen(p.bun));
    await same(driver, "retirement.record", [p.rustPath, "pane", "a", null, null], () => retirement.recordRetirement(p.bun, "pane", "a"));
  });
});

describe("profile stats", () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 7, 11, 12);
  const fake = { countSql: WORKING_TASKS_COUNT_SQL, oldestSql: OLDEST_WORKING_BOARD_SQL };

  function fill(db: Database, seed: number) {
    const r = noise(seed);
    db.run("PRAGMA foreign_keys = OFF");
    const projects = ["/w/alpha", "/w/.hidden", "/w/beta", "/w/x/.topics/agents/me"];
    projects.forEach((path, i) => insert(db, "projects", { id: `p${i}`, name: path.split("/").pop(), slug: `s${i}`, path, archived: r.next() % 4 === 0 ? 1 : 0 }));
    for (let i = 0; i < r.next() % 8; i++) insertTopic(db, `t${i}`, { archived: r.next() % 2, project_path: r.pick([null, ...projects]), updated_at: `2026-0${1 + (r.next() % 8)}-0${1 + (r.next() % 8)}` });
    for (let i = 0; i < r.next() % 40; i++) {
      insert(db, "messages", {
        id: `m${i}`, session_key: "sk-t0", role: r.pick(["user", "assistant"]), content: "c",
        timestamp: r.pick([new Date(NOW - (r.next() % 40) * DAY).toISOString(), new Date(NOW - (r.next() % 4) * DAY).toISOString(), "not a date"]),
        usage_prompt_tokens: r.pick([null, 0, 100, 12345]), usage_completion_tokens: r.pick([null, 7]), cache_read_tokens: r.pick([null, 0, 50]), cost_cents: r.pick([null, 0, 0.5, 12.345, 1]),
      });
    }
    for (let i = 0; i < r.next() % 10; i++) {
      insert(db, "tasks", {
        id: `k${i}`, text: "do", status: r.pick(["todo", "done", "in_progress", "review"]), project_id: r.pick([board.projectIdForPath(r.pick(projects)), "p0", "p2", "nowhere", ""]),
        agent_tokens: r.pick([0, 10, 1000]), agent_cache_read_tokens: r.pick([0, 5]), agent_ms: r.pick([0, 123_456, 9_999_999]),
        completed_at: r.pick([null, new Date(NOW - (r.next() % 40) * DAY).toISOString(), "bad"]),
        in_progress_at: r.pick([null, new Date(NOW - (r.next() % 9) * DAY).toISOString()]), dispatch_state: r.pick([null, "working", "queued"]), created_at: "2026-01-01", updated_at: "2026-01-01",
      });
    }
  }

  test("streaks", async () => {
    const day = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
    for (const list of [[], [0], [1], [2], [0, 1, 2], [1, 2, 3, 5], [0, 2]]) {
      const days = list.map(day);
      await same(driver, "profile.streak", [days, NOW], () => profile.streak(new Set(days), NOW));
    }
  });

  test("statistics and presence over many databases", async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const p = pair((db) => fill(db, seed * 101));
      await same(driver, "profile.compute", [p.rustPath, NOW], () => profile.computeProfileStats(p.bun, NOW));
      await same(driver, "profile.presence", [p.rustPath, -1 + (seed % 4), 2, 1, fake], () => profile.computePresenceCounts(p.bun, -1 + (seed % 4), 2, 1));
    }
  });

  test("an empty and a reduced schema count zero", async () => {
    const empty = pair();
    await same(driver, "profile.compute", [empty.rustPath, NOW], () => profile.computeProfileStats(empty.bun, NOW));
    const reduced = pair((db) => {
      db.run("PRAGMA foreign_keys = OFF");
      for (const t of ["tasks", "messages", "projects"]) db.run(`DROP TABLE ${t}`);
      db.run("CREATE TABLE messages (timestamp TEXT)");
      db.run("INSERT INTO messages VALUES ('2026-08-11T00:00:00.000Z'), (NULL)");
    });
    await same(driver, "profile.compute", [reduced.rustPath, NOW], () => profile.computeProfileStats(reduced.bun, NOW));
    await same(driver, "profile.presence", [reduced.rustPath, 1, 0, 0, fake], () => profile.computePresenceCounts(reduced.bun, 1));
  });

  test("the cache serves one reading for fifteen seconds", async () => {
    const p = pair((db) => insertTopic(db, "a"));
    const change = "INSERT INTO topics (id, name, slug, session_key, created_at, updated_at) VALUES ('b','b','b','sk-b','x','x')";
    for (const later of [NOW + 14_999, NOW + 15_000]) {
      const q = pair((db) => insertTopic(db, "a"));
      await same(driver, "profile.cached", [q.rustPath, NOW, change, later], () => {
        profile.resetProfileStatsCache();
        const first = profile.profileStatsCached(q.bun, NOW);
        q.bun.run(change);
        const second = profile.profileStatsCached(q.bun, later);
        profile.resetProfileStatsCache();
        return [first, second, profile.profileStatsCached(q.bun, later)];
      });
    }
    p.bun.close();
  });
});

describe("project path resolver", () => {
  const base = join(root, "disk");
  const repo = join(base, "home/projects/repo");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "pipe", env: { PATH: process.env.PATH, HOME: home } });
  mkdirSync(repo, { recursive: true });
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "x");
  git("add", ".");
  git("commit", "-qm", "x");
  const worktree = join(base, "trees/repo/feature");
  git("worktree", "add", "-q", "-b", "f", worktree);
  mkdirSync(join(repo, "packages/inner"), { recursive: true });
  symlinkSync(repo, join(base, "home/projects/alias"));
  symlinkSync(repo, join(base, "home/old-place"));
  symlinkSync(join(base, "gone"), join(base, "home/projects/broken"));
  mkdirSync(join(base, "ws/marked"), { recursive: true });
  writeFileSync(join(base, "ws/marked/package.json"), "{}");
  for (const d of ["ws/husk", "ws/node_modules", "ws/.dot", "ws/generale", "ws/tasks/ab", "home/projects/bad"]) mkdirSync(join(base, d), { recursive: true });
  for (const d of ["ws/node_modules", "ws/.dot", "ws/generale"]) writeFileSync(join(base, d, "Makefile"), "");
  writeFileSync(join(base, "home/projects/bad/.git"), "nonsense");
  mkdirSync(join(base, "home/sub"), { recursive: true });
  writeFileSync(join(base, "home/sub/.git"), "gitdir: ../projects/repo/.git\n");
  const projects = [{ id: "r", path: repo, slug: "repo" }, { id: "w", path: worktree, slug: "wt" }, { id: "g", path: "/gone/project", slug: "g" }, { id: "k", path: join(base, "home/projects/alias"), slug: "k" }];
  const probes = [repo, repo + "/", worktree, join(base, "home/projects/alias"), join(base, "home/old-place"), join(repo, "packages/inner"), join(base, "home/sub"),
    join(base, "home/projects/bad"), join(base, "home/projects/broken"), join(base, "gone"), "/gone/project/.claude/worktrees/x", join(repo, ".claude/worktrees/y"),
    join(base, "trees/g/x"), join(base, "trees/nobody/x"), join(base, "trees"), "relative", "", "/"];

  test("aliases, git facts, canonical project", async () => {
    for (const path of probes) {
      await same(driver, "resolver.aliases", [path, join(base, "home")], () => resolver.makeAliasPathFinder(join(base, "home"))(path));
      await same(driver, "resolver.facts", [path], () => resolver.readGitCheckoutFacts(path));
      for (const [rootDir, owners] of [[null, null], [join(base, "trees"), null], [join(base, "trees"), { "/gone/project/.claude/worktrees/x": "r" }]] as const) {
        await same(driver, "resolver.canonical", [path, projects, rootDir, owners], () => resolver.canonicalProjectFor(path, projects, { worktreeRoot: rootDir ?? undefined, worktreeOwner: (p) => (owners as Record<string, string> | null)?.[p] ?? null }));
        await same(driver, "resolver.vanished", [path, projects, rootDir], () => resolver.vanishedWorktreeParent(path, projects, rootDir ?? undefined));
      }
      const id = board.projectIdForPath(path);
      const candidates = [{ path: join(repo), projectStoreId: "r" }, { path: "/nowhere", projectStoreId: null }];
      await same(driver, "resolver.resolve", [id, candidates, join(base, "home")], () => resolver.resolveProjectPath(id, candidates, resolver.makeAliasPathFinder(join(base, "home"))));
    }
  });

  test("projects inside worktrees", async () => {
    const listed = [...projects, { id: "v", path: join(base, "trees/v"), slug: "v" }, { id: "c", path: "/x/.claude/worktrees/q", slug: "c" }, { id: "p", path: worktree, parentId: "r" }];
    for (const rootDir of [join(base, "trees"), null]) {
      await same(driver, "resolver.inside_worktrees", ["", listed, rootDir, null], () => resolver.projectsInsideWorktrees(listed, { worktreeRoot: rootDir ?? undefined }));
    }
  });

  test("selectable folders, workspace scan, candidates", async () => {
    const workspace = join(base, "ws");
    const dirs = [...probes, workspace, join(workspace, "marked"), join(workspace, "husk"), join(workspace, "generale"), join(workspace, "tasks/ab"), join(workspace, "tasks"), join(base, "home"),
      "/u/.claude", "/u/.claude/jarvis", "/u/.claude/worktrees/x", "/u/.topics/worktrees/a", "/u/.config", "/u/.git", "/u/.gitx/y", "/u/a/.ssh/b"];
    for (const path of dirs) {
      await same(driver, "resolver.selectable", [path, workspace, join(base, "home"), null], () => resolver.isSelectableProjectDir(path, { workspaceDir: workspace, homeDir: join(base, "home") }));
      const exists = [path.replace(/\/+$/, ""), path];
      await same(driver, "resolver.selectable", [path, "/u/ws", "/u", exists], () => resolver.isSelectableProjectDir(path, { workspaceDir: "/u/ws", homeDir: "/u", exists: (p) => exists.includes(p) }));
    }
    for (const dir of [workspace, join(base, "nothing"), join(workspace, "marked/package.json")]) {
      await same(driver, "resolver.scan", [dir], () => resolver.scanWorkspaceProjects(dir));
    }
    const registered = [[repo, "r"], [repo, "dup"], [join(workspace, "marked"), "m"]];
    const extra = [repo, "/a/b/", "/a/b", "rel", "", "/a/c/../d"];
    await same(driver, "resolver.candidates", [registered, workspace, extra], () => resolver.buildProjectCandidates({
      projectStore: { list: () => registered.map(([path, id]) => ({ path, id })) } as never, workspaceDir: workspace, extraPaths: () => extra,
    }));
  });

  test("where a new project is born", async () => {
    const r = noise(43);
    const dirs = ["/u/Projects/a", "/u/Projects/b/", "/u/lab/a", "/u/lab/b", "/u/aa/x", "/u/aa/y", "/tmp/s/a", "/tmp/s/b", "/var/folders/a/b", "/var/folders/a/c", "/u/x", "/u/y", "/a", "/b",
      "/u/.topics/w/a", "/u/.topics/w/b", "/u/ws/in/a", "/u/ws/in/b", "rel/a", "", "/u/Projects/a/", "/x/ghost/a", "/x/ghost/b"];
    for (let i = 0; i < 400; i++) {
      const list = Array.from({ length: r.next() % 8 }, () => r.pick(dirs));
      const workspace = r.pick(["/u/ws", "/u/ws/", "/tmp/app/ws"]);
      const exists = r.pick([["/u/Projects", "/u/lab", "/u/aa", "/tmp/s", "/u/ws/in"], ["/u/lab"], []]);
      await same(driver, "resolver.parent_dir", [list, workspace, "/u", exists], () => resolver.newProjectParentDir(list, { workspaceDir: workspace, homeDir: "/u", exists: (p) => exists.includes(p) }));
    }
  });

  test("temporary folders never win the vote", async () => {
    const many = ["/tmp/mc-a", "/tmp/mc-b", "/tmp/mc-c", "/private/tmp/scratch-a", "/private/tmp/scratch-b", "/private/tmp/scratch-c",
      "/var/folders/d8/abc/T/run-a", "/var/folders/d8/abc/T/run-b", "/var/folders/d8/abc/T/run-c", "/Users/x/Projects/alpha", "/Users/x/Projects/beta"];
    for (const [list, workspace] of [[many, "/Users/x/.app-data/workspace"], [["/tmp/mc-a", "/tmp/mc-b"], "/Users/x/.app-data/workspace"], [["/tmp/run/a", "/tmp/run/b"], "/tmp/app/workspace"]] as const) {
      const exists = ["/Users/x/Projects", "/tmp/run", "/tmp", "/private/tmp", "/var/folders/d8/abc/T"];
      await same(driver, "resolver.parent_dir", [list, workspace, "/Users/x", exists], () => resolver.newProjectParentDir(list, { workspaceDir: workspace, homeDir: "/Users/x", exists: (p) => exists.includes(p) }));
    }
  });

  test("scaffolding a new project, on disk and in the store", async () => {
    const side = (name: string) => {
      const dir = join(root, "scaffold", name);
      mkdirSync(join(dir, "projects/one"), { recursive: true });
      mkdirSync(join(dir, "projects/two"), { recursive: true });
      mkdirSync(join(dir, "ws"), { recursive: true });
      writeFileSync(join(dir, "file"), "");
      return dir;
    };
    const bunDir = side("bun");
    const rustDir = side("rust");
    const p = pair((db) => insert(db, "projects", { id: "taken", name: "t", slug: "new-app", path: "/elsewhere" }));
    const s = store.createProjectStore(p.bun);
    const normal = (v: unknown, dir: string) => JSON.parse(JSON.stringify(v).replaceAll(dir, "<dir>").replace(/new-app-[0-9a-z]{1,6}/g, "new-app-<hash>"));
    for (const [name, workspace, known, withStore] of [["New App", "ws", ["projects/one", "projects/two"], true], ["New App", "ws", ["projects/one", "projects/two"], true], ["solo", "ws", [], false], ["x", "file", [], true]] as const) {
      let expected: any;
      try {
        expected = { ok: resolver.scaffoldNewProject(name, { workspaceDir: join(bunDir, workspace), homeDir: home, knownDirs: known.map((k) => join(bunDir, k)), projectStore: withStore ? s : null }) };
      } catch (err) {
        expected = { error: (err as Error).message };
      }
      const got = await driver.call("resolver.scaffold", withStore ? p.rustPath : null, name, join(rustDir, workspace), home, known.map((k) => join(rustDir, k)));
      expect(normal(got, rustDir)).toEqual(normal(expected, bunDir));
      if (expected.ok) expect(readFileSync(join(expected.ok.dir.replace(bunDir, rustDir), "CLAUDE.md"), "utf8")).toBe(readFileSync(join(expected.ok.dir, "CLAUDE.md"), "utf8"));
    }
    // The registered paths differ by the side's folder, and so does the slug hash.
    const rows = (path: string, dir: string) => normal(dump(path, ["projects"]), dir);
    expect(rows(p.rustPath, rustDir)).toEqual(rows(p.bunPath, bunDir));
    expect(existsSync(join(rustDir, "projects/New App/CLAUDE.md"))).toBe(true);
  });
});

describe("tab resolver", () => {
  const PROJ = join(root, "tabs/topics-app");
  const OTHER = join(root, "tabs/darkroom");
  mkdirSync(PROJ, { recursive: true });
  writeFileSync(join(root, "tabs/afile"), "");

  const chat = "t-1";
  function seed(db: Database, variant: number) {
    const r = noise(variant * 977 + 1);
    db.run("PRAGMA foreign_keys = OFF");
    insert(db, "projects", { id: "p1", name: "Topics App", slug: "a", path: PROJ, archived: variant % 5 === 0 ? 1 : 0 });
    insert(db, "projects", { id: "p2", name: "Darkroom", slug: "b", path: OTHER });
    insertTopic(db, chat, { name: "Draft of the mail", project_path: r.pick([PROJ, null, ""]), archived: variant % 7 === 0 ? 1 : 0, worktree_id: r.pick([null, "wt1", "wt2"]) });
    insert(db, "worktrees", { id: "wt1", project_id: "p1", name: "tree one", abs_path: join(root, "tabs/tree"), status: "ready", mode: "branch", branch_name: "b1" });
    insert(db, "worktrees", { id: "wt2", project_id: "p1", name: "tree two", abs_path: join(root, "tabs/tree2"), status: "error", mode: "branch", branch_name: "b2" });
    insertTerminal(db, "s-1", { topic_id: r.pick([null, chat]), cwd: r.pick(["/w", ""]) });
    insert(db, "tasks", { id: "11111111-1111-1111-1111-111111111111", text: "Fix it", project_id: r.pick([board.projectIdForPath(PROJ), "p2", PROJ, "nowhere", ""]), assigned_topic_id: r.pick([null, chat]), archived: variant % 6 === 0 ? 1 : 0, created_at: "x", updated_at: "x" });
    insert(db, "tasks", { id: "22222222-aaaa-1111-1111-111111111111", text: "A", created_at: "x", updated_at: "x" });
    insert(db, "tasks", { id: "22222222-bbbb-1111-1111-111111111111", text: "B", created_at: "x", updated_at: "x" });

    const panes = [
      { id: chat, type: "chat", topicId: chat }, { id: `chat:${chat}`, type: "chat" }, { id: "other", type: "chat", topicId: chat }, { id: "terminal:s-1", type: "terminal" },
      { id: "x", type: "terminal", terminalSessionId: "s-9" }, { id: "browser:ctx", title: "stale" }, { id: `project:${encodeURIComponent(PROJ)}`, type: "project" }, { id: "y", type: "project", projectPath: OTHER },
      { id: "f1", type: "file", filePath: `${PROJ}/src/a.ts` }, { id: "f2", type: "file", filePath: "src/b.ts", diff: true }, { id: "diff:src/c.ts", type: "file", diff: true },
      { id: "__board__" }, { id: "__automations__" },
    ];
    const some = () => panes.filter(() => r.next() % 9 === 0);
    const put = (key: string, value: unknown) => db.run("INSERT OR REPLACE INTO ui_state (key, value) VALUES (?, ?)", [key, typeof value === "string" ? value : JSON.stringify(value)]);
    if (r.next() % 8) {
      put("pane-store-v2", r.next() % 15 === 0 ? "{broken" : {
        panes: Object.fromEntries(some().map((p) => [p.id, p])),
        closedStack: some().map((pane) => ({ pane, projectPath: r.pick([undefined, PROJ, ""]) })),
        tombstones: Object.fromEntries(some().map((p) => [p.id, 1])),
      });
    }
    for (const path of [PROJ, OTHER, "/w/unknown"]) {
      if (r.next() % 3 === 0) put(keys.projectPanesKey(path), { nonChatPanes: some(), openChatTopicIds: r.pick([[], [chat], "no"]) });
    }
    if (r.next() % 2) put("task-browser-tabs:k1", { tabs: r.pick([[{ contextId: "ctx", title: " Drawer " }], [{ contextId: "zzz" }], null]) });
    if (r.next() % 2) put("task-browser-layout:11111111-1111-1111-1111-111111111111", { groups: [{ paneIds: r.pick([["browser:ctx"], ["thread"], [1]]) }] });
  }

  const targets: Array<Parameters<typeof buildTabPath>[0]> = [
    { kind: "chat", key: chat }, { kind: "chat", key: "ghost" }, { kind: "terminal", key: "s-1" }, { kind: "terminal", key: "s-9" }, { kind: "browser", key: "ctx" }, { kind: "browser", key: "ctx", projectPath: PROJ },
    { kind: "browser", key: "none", taskId: "k7" }, { kind: "project", key: PROJ }, { kind: "project", key: OTHER }, { kind: "project", key: join(root, "tabs") }, { kind: "project", key: join(root, "tabs/afile") },
    { kind: "project", key: join(root, "tabs/tree") }, { kind: "project", key: "/nowhere/x" }, { kind: "file", key: "src/a.ts", projectPath: PROJ }, { kind: "file", key: `${PROJ}/src/a.ts`, projectPath: PROJ },
    { kind: "diff", key: "src/b.ts", projectPath: PROJ }, { kind: "diff", key: "src/c.ts", projectPath: PROJ }, { kind: "file", key: "z", projectPath: "/nowhere" },
    { kind: "panel", key: "board" }, { kind: "panel", key: "dashboard" }, { kind: "panel", key: "automations" }, { kind: "panel", key: "profile" },
    { kind: "task", key: "11111111-1111-1111-1111-111111111111" }, { kind: "task", key: "11111111" }, { kind: "task", key: "22222222" }, { kind: "task", key: "99999999" },
  ];

  test("every kind of permalink over many states of the app", async () => {
    for (let variant = 0; variant < 60; variant++) {
      const p = pair((db) => seed(db, variant));
      const r = noise(variant + 3);
      const extra = {
        contexts: r.pick([[], [{ id: "ctx", url: "http://x", title: "Live" }], [{ id: "ctx", url: " http://y ", title: "  " }], [{ id: "ctx", url: "", title: "" }]]),
        delegated: r.pick([[], ["ctx"], ["none"]]),
        cwds: r.pick([{}, { [chat]: "/injected" }, { [chat]: "" }]),
      };
      const deps: tabs.TabResolverDeps = {
        db: p.bun, listBrowserContexts: () => extra.contexts, listDelegatedContextIds: () => extra.delegated,
        resolveCwdForTopic: (id) => (extra.cwds as Record<string, string>)[id] ?? null,
      };
      await same(driver, "tabs.known_paths", [p.rustPath], () => tabs.knownProjectPaths(p.bun));
      for (const target of targets) {
        const ref = buildTabPath(target)!;
        const parsed = parseTabRef(ref)!;
        const taskRefs: Record<string, unknown> = {};
        if (parsed.kind === "task") {
          try {
            taskRefs[parsed.key] = resolveTaskIdRef(p.bun, parsed.key);
          } catch { /* thrown on both sides */ }
        }
        const fake = { targets: { [ref]: parsed }, describe: describeTabTarget(parsed), taskRefs, deps: extra };
        await same(driver, "tabs.resolve", [p.rustPath, ref, fake], () => tabs.resolveTabRef(ref, deps));
      }
      p.bun.close();
    }
  });

  test("unknown hashes, a real djb2 collision, traversal", async () => {
    const A = "/Users/x/proj-Aa";
    const B = "/Users/x/proj-BB";
    const p = pair((db) => {
      insert(db, "projects", { id: "pA", name: "A", slug: "a", path: A });
      insert(db, "projects", { id: "pB", name: "B", slug: "b", path: B });
      db.run("INSERT INTO ui_state (key, value) VALUES (?, ?)", [keys.projectPanesKey(A), JSON.stringify({ nonChatPanes: [{ id: "browser:c-9", type: "browser" }] })]);
      db.run("INSERT INTO ui_state (key, value) VALUES ('topics-project-panes-zzzz9', ?)", [JSON.stringify({ nonChatPanes: [{ id: "browser:orphan", type: "browser" }] })]);
    });
    const traversal = `${PROJ}/../topics-app`;
    for (const ref of [
      buildTabPath({ kind: "browser", key: "c-9" })!, buildTabPath({ kind: "browser", key: "c-9", projectPath: B })!, buildTabPath({ kind: "browser", key: "orphan" })!,
      buildTabPath({ kind: "project", key: traversal })!, "/task/a-title-11111111-1111-1111-1111-111111111111", "/topic/t-1",
    ]) {
      const parsed = parseTabRef(ref)!;
      const taskRefs: Record<string, unknown> = {};
      if (parsed.kind === "task") taskRefs[parsed.key] = resolveTaskIdRef(p.bun, parsed.key);
      await same(driver, "tabs.resolve", [p.rustPath, ref, { targets: { [ref]: parsed }, describe: describeTabTarget(parsed), taskRefs, deps: {} }], () => tabs.resolveTabRef(ref, { db: p.bun }));
    }
    // Read only: not a row of `ui_state` moved.
    expect(dump(p.rustPath, ["ui_state"])).toEqual(dump(p.bunPath, ["ui_state"]));
  });

  test("not a permalink, and a database with no tables", async () => {
    const p = pair((db) => {
      db.run("PRAGMA foreign_keys = OFF");
      for (const t of ["ui_state", "topics", "projects", "worktrees", "tasks", "terminal_sessions"]) db.run(`DROP TABLE ${t}`);
    });
    await same(driver, "tabs.resolve", [p.rustPath, "ciao", {}], () => tabs.resolveTabRef("ciao", { db: p.bun }));
    for (const target of targets) {
      const ref = buildTabPath(target)!;
      const parsed = parseTabRef(ref)!;
      const fake = { targets: { [ref]: parsed }, describe: describeTabTarget(parsed), deps: {} };
      await same(driver, "tabs.resolve", [p.rustPath, ref, fake], () => tabs.resolveTabRef(ref, { db: p.bun }));
    }
  });

  test("which strings may become a stat", async () => {
    const r = noise(47);
    const inputs = ["", "/", "//", "/a", "/a/", "/a//", "/a//b", "/a/../b", "/a/./b", "/a/..", "relative", " /a ", "/a\0b", "/" + "x".repeat(4096), PROJ, PROJ + "/", join(root, "tabs/afile"), join(root, "tabs/afile") + "/",
      ...Array.from({ length: 300 }, () => "/" + r.text(["a", "/", ".", "..", " "], 8))];
    for (const s of inputs) {
      await same(driver, "tabs.addressable", [s], () => tabs.isAddressableProjectPath(s));
      await same(driver, "tabs.dir_on_disk", [s], () => tabs.projectDirOnDisk(s));
    }
  });
});
