/**
 * The rules of `shared/*`: each TypeScript function and its Rust translation on
 * the same arguments, compared byte for byte as JSON.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as contractCard from "../../../shared/agent-card-contract";
import * as base from "../../../shared/board-base";
import * as contract from "../../../shared/board-contract";
import * as feed from "../../../shared/board-feed";
import * as parking from "../../../shared/board-parking";
import * as questions from "../../../shared/board-questions";
import { hasCodeToLand } from "../../../shared/board";
import * as authors from "../../../shared/comment-author";
import { parseClaudeModelId } from "../../../shared/claude-model-id";
import * as coding from "../../../shared/task-coding-models";
import * as countdown from "../../../shared/task-countdown";
import * as labels from "../../../shared/task-labels";
import * as peek from "../../../shared/task-session-peek";
import * as attempt from "../../../shared/task-attempt";
import * as similarity from "../../../shared/task-similarity";
import { taskIdFromSegment } from "../../../shared/task-slug";
import * as tool from "../../../shared/task-tool";
import { join } from "node:path";
import { bunShared } from "../../bun-shared";
import { recordedCases } from "../../recorded";
import { outcomeOf, startRust } from "./harness";

let rust: ReturnType<typeof startRust>;
beforeAll(() => { rust = startRust(); });
afterAll(() => rust?.stop());

const modules: Record<string, unknown>[] = [contractCard, base, contract, feed, parking, questions, { hasCodeToLand }, authors, { parseClaudeModelId }, coding, countdown, labels, peek, attempt, similarity, { taskIdFromSegment }, tool];
const functions = Object.assign({}, ...modules) as Record<string, (...args: any[]) => unknown>; // allow-any: a table of functions

// What left `shared/` with the Bun server answers from its recorded cases.
const gone: Record<string, string[]> = {
  "agent-card-contract": ["agentCardGaps", "automationCardReason", "isReminderSyncSource"],
  "board-base": ["acceptanceBarLine", "formatKickoffRules", "missingReviewCardFields", "readTaskWeight"],
  "board-contract": ["ciEvidenceJobName", "ciEvidenceNamesAJob", "ciEvidenceWorkflow", "sizingDispatchCap"],
  "board-parking": ["parseWaitUntil", "waitReasonKey"],
  "board-questions": ["hasDeliveredWork"],
  "comment-author": ["agentAuthor", "canonicalAgentAuthor", "recordedActor"],
  "task-labels": ["isKindLabel"],
};
for (const [mod, names] of Object.entries(gone)) {
  const recorded = bunShared(import.meta.path, mod);
  for (const name of names) functions[name] ??= recorded[name];
}
const cases = recordedCases(import.meta.path);

/** Runs `name` on both sides for every argument list and reports the first differences. */
async function same(name: string, cases: unknown[][], bun = functions[name]!) {
  expect(typeof bun, name).toBe("function");
  const differences: unknown[] = [];
  for (const args of cases) {
    // What crosses to Rust is JSON: Bun gets the same values.
    const wire = JSON.parse(JSON.stringify(args)) as unknown[];
    const expected = outcomeOf(() => bun(...(JSON.parse(JSON.stringify(wire)) as unknown[]).map((a) => a ?? undefined)));
    const { calls: _, ...got } = await rust.ask({ fn: `pure.${name}`, args: wire });
    if (JSON.stringify(got) !== JSON.stringify(expected)) differences.push({ args, bun: expected, rust: got });
  }
  expect(differences.slice(0, 5), `${name}: ${differences.length} of ${cases.length} differ`).toEqual([]);
}

const each = (values: unknown[]) => values.map((v) => [v]);

/** A small deterministic generator of strings made of the pieces a rule looks at. */
function fuzz(pieces: string[], count: number, seed = 7): string[] {
  let state = seed;
  const next = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n); };
  return Array.from({ length: count }, () => Array.from({ length: next(14) }, () => pieces[next(pieces.length)]).join(""));
}

const UUID = "0f9a1c2b-3d4e-5f60-8a9b-0c1d2e3f4a5b";

describe("agent card contract", () => {
  test("gaps and reasons", async () => {
    const texts = [null, "", "   ", "short", "x".repeat(19), "x".repeat(20), "😀".repeat(10), "\u{feff}  long enough description here  ", "\u0085".repeat(20)];
    await same("agentCardGaps", texts.flatMap((d) => [[{ description: d, bar: d, source: d, hasDirectory: true }], [{ description: d, hasDirectory: false }]]));
    const sources = [null, "", "message:", "message:1", "Reminder:abc", " REMINDER: ", "task-sync", "task-sync:x", "task-syncx", "goal:2", "İmessage:1"];
    await same("isReminderSyncSource", each(sources));
    await same("automationCardReason", sources.flatMap((source) => [[{ source }], [{ source, kind: " Product " }], [{ source, blocks: " a " }], [{ source, blocks: "  " }]]));
  });
});

describe("board base", () => {
  test("every text constant", async () => {
    // The constants of Bun's `board-base`, most of which left the repository with it.
    const strings = cases.take("board-base constants", () => {
      const bun = require(join(process.env.TOPICS_REFERENCE_ROOT!, "shared", "board-base")) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(bun).filter(([k, v]) => /^[A-Z0-9_]+$/.test(k) && typeof v === "string"));
    });
    const got = (await rust.ask({ fn: "pure.constants", args: [] })).ok;
    expect(got).toEqual(strings);
  });

  test("ids, status events, kickoff rules", async () => {
    await same("projectIdForPath", each(["", "/", "\\", "/home/x/projects/app", "/home/x/projects/app///", "C:\\code\\tool\\", "relative", "/p/Ünï 😀/dir with space", "a".repeat(500), ...fuzz(["/", "\\", "a", "é", "😀", " ", ".", "-", "z9"], 200)]));
    const reasons = [null, "", "  ", "a\n\n b\t c", "x".repeat(200), "y".repeat(159) + " tail", "😀".repeat(100), "\u{2028}sep\u{a0}"];
    await same("formatStatusEvent", reasons.map((r) => ["todo", "review", r]));
    const events = ["", "todo", "todo→done", "todo → done · why", "todo→done · ", "a→b→c · d · e", "→", " · →x", ...fuzz(["→", " · ", "todo", " ", "done", "·"], 200)];
    await same("parseStatusEvent", each(events));
    await same("statusEventEnters", events.map((e) => [e, "done"]));
    await same("missingReviewCardFields", each(["", base.REVIEW_CARD_FIELDS.join("\n"), `${base.REVIEW_CARD_FIELDS[2]}: x`]));
    await same("formatKickoffRules", each(["", "\n\n", "one\n- two\n  three\n\tfour\n\u{a0}five\n-six", "a\r\nb"]));
    await same("acceptanceBarLine", each(["", "cargo test green"]));
    await same("readTaskWeight", each(["light", "heavy", "", "Heavy", null, 1]));
    await same("isAgentWorking", each(["queued", "starting", "working", "stopped", "", null]));
  });
});

describe("board contract", () => {
  const cmds = ["", "github-ci:e2e", "  github-ci:e2e  ", "github-ci:", "github-ci:ci.yml/unit", "github-ci:ci.yaml/", "github-ci:ci.yml/a/b", "github-ci:dir/ci.yml/x", "github-ci:my ci.yml/x", "github-ci: ", "bun test", "github-ci:x.yml/ job ", "github-ci:x.yml/a\nb"];
  test("ci checks", async () => {
    const checks = cmds.map((cmd) => [{ name: "c", cmd }]);
    for (const name of ["isCiEvidenceCheck", "ciEvidenceNamesAJob", "ciEvidenceJobName", "ciEvidenceWorkflow"]) await same(name, checks);
    const run = { name: "a", cmd: "github-ci:e2e", ok: false, code: null, ms: 0, timedOut: false, tail: "" };
    await same("ciVerdictMissing", [
      [{}], [{ checksState: "unknown" }], [{ checksState: "unknown", checks: null }], [{ checksState: "pass", checks: [{ ...run, notMeasured: true }] }],
      [{ checksState: "unknown", checks: [{ ...run, notMeasured: true }] }], [{ checksState: "unknown", checks: [{ ...run, notMeasured: true, skipped: true }] }],
      [{ checksState: "unknown", checks: [{ ...run, cmd: "bun", notMeasured: true }] }],
    ]);
  });

  test("the cap of the machine", async () => {
    const numbers = [0, 0.5, -0.5, 1, 2.9, 20, 21, -3, 1000];
    await same("clampGlobalCap", each(numbers));
    const caps = numbers.flatMap((max) => [{ auto: false, max }, { auto: true, max }]);
    await same("isGlobalCapOff", each(caps));
    for (const name of ["effectiveDispatchCap", "sizingDispatchCap"]) await same(name, caps.flatMap((cap) => [[cap, null], [cap, 0], [cap, 7]]));
  });
});

describe("board feed", () => {
  test("omitted keys, order kept", async () => {
    const task = Object.fromEntries([...feed.FEED_OMITTED_TASK_FIELDS, "id", ...feed.PROJECT_LIST_OMITTED_TASK_FIELDS, "text", "labels"].map((k, i) => [k, i]));
    await same("toFeedTask", [[task], [{}]]);
    await same("toProjectListTask", [[task], [{}]]);
  });
});

describe("board parking", () => {
  test("notes and wait reasons", async () => {
    for (const d of ["requeue", "archive", "promote"]) await same("noteParkedChildrenResolved", [[d, 0], [d, 3]]);
    const notes = [parking.NOTE_STOPPED_BY_HUMAN, `  ${parking.NOTE_ARCHIVED_BY_HUMAN}\n`, parking.NOTE_UNQUEUED_BY_HUMAN, ...(["requeue", "archive", "promote"] as const).map((d) => parking.noteParkedChildrenResolved(d, 12)), "Sbloccato: x sottotask archiviati.", "Sbloccato: 1 sottotask archiviati", ""];
    await same("isMachineNote", each(notes));
    await same("waitReasonKey", each(["", "Waiting  for CI #42 until 12:30", "PR 5.5/6-7 slot İ", "a\u{a0}\u{a0}b", ...fuzz(["1", "23", ".", ":", "/", "-", " ", "PR", "Σ", "ς", "\n"], 200)]));
  });

  test("dates named by a wait", async () => {
    const now = Date.UTC(2026, 11, 24, 12);
    const dates = ["fino al 3/10", "Fino a 25/12", "DAL 1/1/27", "dopo il 31/02", "entro il 29/02/2028", "al 30.12.2026", "al 3/10/2026.", "al 3/10/2026 ok", "al 3/10.", "al 5/11 e al 6/1", "al 1/13 al 2/2", "fino al 20/11", "fino al 24/12", "al 25/12/1", "al 25/12/100", "pal 25/12", "èal 25/12", "al25/12", "al 0/5", "al 32/1", "al 25/12x", "fino al  25/12/2026/1", "al 1/1", "dal 29/2"];
    await same("parseWaitUntil", [...dates, ...fuzz(["al ", "fino ", "a ", "25", "12", "1", "/", ".", "2027", " ", "x", "Dal "], 600)].flatMap((d) => [[d, now], [d, Date.UTC(2027, 1, 28)]]));
  });

  test("action labels", async () => {
    const texts = [null, "", "Landa su main", " landa SU main! ", "Landa su main (consigliata)", "1. Approva il piano", "Landa e pubblica ✅", "Rimetti in coda i sottotask", "Archivia i sottotask.", "La prendo in mano io", "Promuovi i sottotask a task", "Da rivedere", "Ａpprova", "ΟΔΟΣ ΟΔΟΣ", "İstanbul", "a_b-c"];
    for (const name of ["normalizeActionLabel"]) await same(name, each(texts.filter((t) => t !== null)));
    for (const name of ["isLandActionLabel", "isPublishActionLabel", "isRequeueParkedLabel", "isArchiveParkedLabel", "isTakeOverParkedLabel", "isPromoteParkedLabel", "isBoardActionLabel"]) await same(name, each(texts));
    await same("normalizeActionLabel", each(fuzz(["A", "é", "1", " ", "!", "Σ", "_", "\t", "ß", "\u{200b}", "日"], 300)));
    await same("hasPlanApproveOption", [[[]], [["no"]], [["x", "APPROVA IL PIANO."]]]);
  });

  test("who works a subtask", async () => {
    const rows = ["in_progress", "todo"].flatMap((status) => ["working", "queued", "stopped", null, ""].flatMap((dispatchState) => [false, true].map((archived) => ({ id: "p", text: "Parent", status, dispatchState, archived }))));
    await same("isAncestorAtWork", each(rows));
    const tasks = ["in_progress", "done"].flatMap((status) => [null, "", "p"].flatMap((parentTaskId) => [null, "t"].flatMap((assignedTopicId) => [null, "queued"].map((dispatchState) => ({ status, parentTaskId, assignedTopicId, dispatchState })))));
    await same("isUnattributedSubtask", each(tasks));
    await same("deriveSubtaskWork", tasks.flatMap((t) => [[t, []], [t, rows.slice(0, 6)], [t, [rows[1]]]]));
  });
});

const comment = (content: string, kind: string | null = "comment", author: string | null = "user", messageId: string | null = null, extra: object = {}) =>
  ({ id: `c${content.length}`, content, kind, author, messageId, ...extra });
const ASK = "```question\nWhich one?\n- A\n- B\n- Landa e pubblica\n```";

describe("board questions", () => {
  test("the question block", async () => {
    const texts = ["", "no fence", ASK, ASK.replaceAll("\n", "\r\n"), "```question ok - a - b```", "```question - a - b```", "```question pick - - x -  ```", "```question   ```", "```question\n- only options\n```", "```question\nq1\nq2\n* A\n-B\n-  Landa   E Pubblica\n```", "```questionx ```", "a ```question\u{a0}Q?``` b ```question R```", "```question\nq\n- a\rb\n```"];
    await same("parseQuestionBlock", each([...texts, ...fuzz(["```question", "```", "\n", " - ", "- ", "* ", "a", " ", "?", "Landa e pubblica", "\r\n"], 500)]));
    await same("questionAsksHuman", each([null, { options: [] }, { options: ["Landa su main"] }, { options: ["Landa su main", "x"] }]));
  });

  test("speech and the pending question", async () => {
    const authorsList = [null, "", "user", "User", " system ", "dispatcher", "verifier", "guest:", "Guest: d1", "agent:", "agent:0123456789abcdef", "AGENT: x y", "Mario Rossi", "a b c d", "a".repeat(25), "line\nbreak", "😀".repeat(13), "agent"];
    const speech = ["comment", "status", "service", "delivery", null].flatMap((kind) => authorsList.map((author) => ({ kind, author })));
    await same("isThreadSpeech", each([null, ...speech]));
    await same("isPersonSpeech", each([null, ...speech, { author: "user", quiet: true }]));
    const delivery = comment("done", "delivery", "agent:x", "m1");
    const threads = [
      [], [comment(ASK)], [comment(ASK), comment("reply")], [comment(ASK), comment("moved", "status")], [comment(ASK), comment("note", "service")],
      [comment(ASK), comment("quiet", "comment", "user", null, { quiet: true })], [comment(ASK, "comment", "agent:x", "m1"), delivery],
      [comment(ASK, "comment", "agent:x", "m2"), delivery], [comment(ASK, "comment", "agent:y", "m1"), delivery],
      [comment(ASK, "comment", "agent:x", "m1"), delivery, delivery], [delivery], [comment("x", "delivery", "user", "m1")],
      [comment(ASK, "comment", "agent:x", "m1"), comment("```question", "delivery", "agent:x", "m1")],
      [comment(ASK, "comment", "agent:x", "m1"), comment("x", "delivery", "agent:x", "  ")],
    ];
    await same("pendingQuestionComment", each(threads));
    await same("pendingQuestion", each(threads));
    const id = comment(ASK).id;
    await same("pressedADeadQuickReply", threads.flatMap((t) => [[t, id, " a "], [t, id, "z"], [t, "", "a"], [t, id, "  "]]));
  });

  test("delivery verdicts", async () => {
    const rows = ["done", "review", "todo"].flatMap((status) => [null, "landed", "unlanded"].flatMap((landingState) => [null, "", "abc"].map((deliveryCommit) => ({ status, landingState, deliveryCommit }))));
    for (const name of ["showsLandingDebt", "hasDeliveredWork", "isLandedWork"]) await same(name, each(rows));
    const code = [null, "t"].flatMap((assignedTopicId) => [null, "", "b"].flatMap((deliveryBranch) => [null, "landed", "superseded", "unpushed", "unlanded"].flatMap((landingState) => [null, 0, 2].flatMap((n) => [null, "c"].map((deliveryCommit) => ({ assignedTopicId, deliveryBranch, landingState, deliveryFilesChanged: n, deliveryUncommittedFiles: n === 2 ? 0 : n, deliveryCommit }))))));
    await same("hasCodeToLand", each(code));
  });
});

describe("comment authors", () => {
  const signers = ["", " ", "user", "USER", "system", " Agent : ab ", "agent:ab cd", "agent::", "agentx", "guest: 12 ", "Ann", "one two three", "one  two\tthree four", "\u{feff}user\u{feff}", ...fuzz(["agent", ":", "guest", " ", "x", "User", "\n", "é", "0123456789"], 300)];
  test("labels and canonical signatures", async () => {
    for (const name of ["commentAuthorLabel", "canonicalAgentAuthor", "agentAuthor"]) await same(name, each([null, ...signers]));
    await same("recordedActor", signers.map((s) => ["human", s]));
    await same("agentAuthorSql", [["author"], ["c.author"]]);
  });
});

const snapshot = (over: Record<string, Partial<Record<string, unknown>>> = {}, defaultProvider: string | null = null) => ({
  providers: [
    { name: "topics", status: "ready", models: ["claude-opus-5-6", "claude-haiku-4-5-20251001"], requirements: [] },
    { name: "claude-code", label: "Claude Code", status: "ready", models: ["claude-opus-5-6", "claude-sonnet-5-6", "other"], requirements: [] },
    { name: "jcode", status: "ready", models: ["free-auto", "claude-sonnet-5-6", "qwen"], requirements: [] },
    { name: "codex", status: "ready", models: ["gpt-6", "mini"], requirements: [] },
    { name: "muse", status: "ready", models: [], requirements: [{ present: false, hint: "install muse" }] },
    { name: "chat-only", status: "ready", models: ["claude-x"], capabilities: [], requirements: [] },
  ].map((p) => ({ ...p, ...over[p.name] })),
  defaultProvider,
});

describe("coding models", () => {
  const values = [null, "", " auto ", "free:auto", "codex", "muse", "codex:auto", "codex:", "muse:m1", "claude-code:claude-opus-5-6", "claude-code:auto", "topics:claude-haiku-4-5", "jcode:free-auto", "nope:x", ":x", "gpt-6", "gpt-9", "claude-opus-5-6", "claude-haiku-4-5", "claude-none-1", "opus", "Sonnet[1M]", "claude-code:qwen"];
  const snapshots = [
    null, snapshot(), snapshot({}, "claude-code"), snapshot({}, "codex"),
    snapshot({ codex: { status: "loading" } }, "codex"), snapshot({ codex: { status: "error", lastError: "boom" } }, "codex"),
    snapshot({ topics: { status: "loading" } }), snapshot({ topics: { status: "error" }, "claude-code": { status: "loading", models: ["claude-opus-5-6"] } }),
    snapshot({ topics: { status: "error" }, "claude-code": { status: "error" }, jcode: { status: "error" }, codex: { status: "error" }, muse: { status: "error" } }),
    snapshot({ topics: { models: [] } }),
    { providers: [], defaultProvider: null },
  ];

  test("selection, options, catalog", async () => {
    await same("taskModelSelection", each(values));
    await same("taskModelValue", [["codex", null], ["codex", ""], ["muse", "m"]]);
    await same("taskExecutionOptions", each(snapshots));
    await same("availableTaskModels", each([...snapshots, snapshot({ codex: { models: [] }, muse: { models: ["a"] } })]));
    await same("topicsCatalogPending", each(snapshots));
    await same("nativeModelId", each(["claude-haiku-4-5", "claude-opus-5-6", ""]));
    await same("isTopicsModelServed", values.flatMap((m) => [[m, null], [m, []], [m, ["claude-opus-5-6", "claude-sonnet-4-5[1m]", "claude-haiku-4-5-20251001"]]]));
    await same("parseClaudeModelId", each(["claude-opus-5-6", " CLAUDE-HAIKU-4-5-20251001 ", "claude-fable-5", "claude-sonnet-5-6[1m] ", "claude-3-opus", "x"]));
    await same("automaticChatTarget", [true, false, null].flatMap((stored) => ["claude-x", "gpt", null].map((m) => [stored, m, "codex"])));
  });

  test("routing", async () => {
    const dates = [null, "", "2026-09-22T17:59:59.999Z", "2026-09-22T18:00:00Z", "2026-09-22T19:00:00+02:00", "2026-09-22", "2027-01-01T00:00:00Z", "junk"];
    await same("effectiveTopicsRouting", [true, false, null].flatMap((r) => ["claude-code:x", "codex", null].flatMap((v) => ["chat", "task", "taskSession"].flatMap((scope) => dates.map((d) => [r, v, scope, d])))));
    const targets = [{ provider: null, model: null }, { provider: "topics", model: "claude-none-1" }, { provider: "codex", model: "gpt-6" }, { provider: "claude-code", model: "claude-opus-5-6" }, { provider: "jcode", model: "sonnet" }];
    await same("topicsRoute", [true, false, null].flatMap((r) => targets.flatMap((t) => snapshots.flatMap((s) => ["chat", "task"].map((scope) => [r, t, s, scope, "claude-code:x", "2026-01-01T00:00:00Z"])))));
  });

  test("the provider of a model, refusals included", async () => {
    await same("taskProviderForModel", values.flatMap((v) => snapshots.flatMap((s) => [[v, s, false], [v, s, true]])));
  });

  test("a bound session", async () => {
    const sessions = [null, {}, ...["claude-code", "claude-code-team", "topics", "codex", "muse", "jcode", "other"].flatMap((provider) => [null, true, false].flatMap((topicsRouting) => [null, "claude-opus-5-6", "gpt-6"].map((model) => ({ provider, model, topicsRouting }))))];
    const cases = ["claude-opus-5-6", "codex", "codex:gpt-6", "claude-code:auto", "topics:claude-opus-5-6", "gpt-6", null].flatMap((v) => sessions.flatMap((s) => [null, true, false].map((r) => [v, s, r])));
    for (const name of ["reusedSessionRouting", "reusedSessionRouteConflict", "taskModelMatchesSession"]) await same(name, cases);
  });
});

describe("countdown estimates", () => {
  test("basis", async () => {
    const samples = (ms: number[]) => [ms.map((agentMs) => ({ agentMs }))];
    const long = Array.from({ length: 70 }, (_, i) => (i * 7919) % 100003);
    await same("estimateBasis", [samples([]), samples([1, 2, 3, 4]), samples([5, 0, -1, 4, 3, 2, 1]), samples([10, 20, 30, 40, 50]), samples(long), samples(long.slice(20, 29))]);
  });
});

describe("labels", () => {
  const paths = ["", "client/src/a.tsx", "./client/src/a.test.ts", "client/src/b.spec.mjs", "server/x.ts", "tests/e2e/a.ts", "a/b.test.cjsx", ".test.ts", "a/.spec.ts", "README.md", "docs/x.png", "openspec/a", ".github/workflows/x.yml", "tsconfig.json", "x/tsconfig.build.json", "vite.config.mts", "package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "native/Cargo.toml", "Dockerfile", "knip.jsonc", ".gitignore", "a/.env.example", ".env", "yarn.lock", "packagex.json"];
  test("files", async () => {
    for (const name of ["isUserVisibleFile", "isDocumentFile", "isTestFile", "isBuildFile"]) await same(name, each(paths));
    const sets = [[], ...paths.map((p) => [p]), paths.slice(1, 4), paths.slice(3, 8), ["README.md", "docs/a"]];
    await same("deriveCloser", each(sets));
    await same("deriveKind", sets.flatMap((s) => [[s.map((path) => ({ path, added: false }))], [s.map((path, i) => ({ path, added: i === 0 }))]]));
  });
  test("labels", async () => {
    const values = [...labels.TASK_LABELS, "", "other", null, 3];
    for (const name of ["isTaskLabel", "isCloserLabel", "isKindLabel"]) await same(name, each(values));
    await same("normalizeLabels", [[[]], [values], [["visibile", "bugfix", "decisione", "bugfix", "invisibile", "chore", "chore"]]]);
    await same("whoCloses", [["invisibile"], ["visibile"], []].flatMap((l) => ["pass", "fail", null].map((s) => [l, s])));
  });
});

describe("session peek and attempts", () => {
  test("peek", async () => {
    const tasks = [{ assignedTopicId: null, dispatchState: null }, { assignedTopicId: "", dispatchState: "x" }, { assignedTopicId: "t", dispatchState: null, agentTokens: 0, agentCostCents: 3 }, { assignedTopicId: "t", dispatchState: "working", inProgressAt: "2026-01-01", agentTokens: 5 }];
    const messages = [[], [{ content: "a\r\n\n b \nc\nd\n" + "x".repeat(300), timestamp: "ts" }], [{ content: "old", timestamp: null }, { content: "  ", timestamp: null }]];
    await same("selectTaskSessionPeek", tasks.flatMap((t) => messages.flatMap((m) => [[t, m], [t, m, "Bash", { content: "live\n😀".repeat(80), startedAt: "s" }]])));
    const doings = [{ tool: "Bash", lines: ["a", "  ", "b\nc", "x".repeat(300)], since: "2026-01-02" }, { tool: "", lines: [1, "y"], since: null }, { lines: "no" }, {}];
    await same("readTaskSessionDoing", [...doings, null, 3, "s", []].map((d) => [d]));
    await same("remoteSessionPeek", tasks.flatMap((t) => [{ tool: null, lines: [], since: null }, ...doings, "s"].map((d) => [t, d])));
    await same("lastMessageLines", [["a\nb\nc\nd"], ["a\nb\nc\nd", 1], ["a\nb", 0], ["a\nb", -2], ["a\rb"]]);
  });
  test("attempts", async () => {
    const made = (idx: number, over: object = {}) => ({ idx, state: "delivered", commit: "c", filesChanged: 2, insertions: 3, deletions: null, branch: "b", summary: "did\nit", error: null, ...over });
    const all = [made(2), made(1, { state: "failed", commit: null, summary: null, error: "boom" }), made(3, { state: "running", summary: "" }), made(4, { filesChanged: 0, branch: null, summary: null }), made(5, { commit: "", error: "" })];
    for (const name of ["attemptHasWork", "formatAttemptStat"]) await same(name, each(all));
    await same("formatFanoutComment", [[all], [[all[1]]], [[]]]);
  });
});

describe("similar cards", () => {
  const titles = [
    "", "Fix the board", "  4b. «Fix» the board's /api/memory ", "1) (2) [3a]. - Priorità della coda: più veloce", "🚀 ✅ Migrate store.update to v2.2.112",
    "Migrate store.update to v2.2.113", "Correggere il commit f8807ccc nel ramo principale", "Correggere il commit abcdef12 nel ramo principale",
    "Correggere il commit deadbee nel ramo principale", "browser_eval_js non risponde dopo il riavvio", "browser_eval_js non risponde al riavvio del server",
    "La board è lenta quando ci sono molte card aperte", "Board lenta con molte card aperte", "il la di e", "•• x", "ｆｕｌｌ width ½ ﬁle", "İ ß Σ",
  ];
  const fuzzed = fuzz(["fix ", "board ", "card ", "the ", "/api", ".ts", "_x", "12", "ab3f9c1 ", "Ü ", "- ", "4. ", "«", "’", "🚀", " ", "slow "], 150);
  test("normalize and tokenize", async () => {
    await same("normalizeTaskText", each([...titles, ...fuzzed]));
    await same("tokenizeTaskText", each([...titles, ...fuzzed]));
  });
  test("verdicts, neighbours and groups", async () => {
    await same("compareTasks", titles.flatMap((a) => titles.map((b) => [a, b])));
    await same("compareTasks", [["one two three four", "five six seven eight", 0.72, "shared words describe this thing well", "shared words describe this thing well"], ["a b", "a b c", 0.1, "x".repeat(500), "x"]]);
    const cards = [...titles, ...fuzzed.slice(0, 60)].map((text, i) => ({ id: `id-${i}`, text, description: i % 3 ? null : "the board is slow with many open cards " + (i % 2), createdAt: i % 4 ? `2026-0${1 + (i % 9)}-01T00:00:00.000Z` : null }));
    await same("findNeighbours", titles.flatMap((t) => [[t, cards], [t, cards, { limit: 2, minScore: 0 }], [t, cards, { description: "the board is slow with many open cards 1", limit: 50 }]]));
    await same("findDuplicateGroups", [[cards], [[]], [[...cards].reverse()]]);
  });
});

describe("links and tool calls", () => {
  test("card id in a segment", async () => {
    await same("taskIdFromSegment", each(["", UUID, `a-slug-${UUID}`, `x${UUID}`, `slug-${UUID.toUpperCase()}`, `${UUID}-tail`, "plain"]));
  });
  test("calls on a card", async () => {
    const names = ["", "create_task", " mcp__topics__Update_Task ", "a__b__review_task", "board_review", "board_land", "board_status", "board_comment", "comment_task__", "Bash", "get_task", "board_create"];
    await same("taskToolName", each(names));
    const results = [undefined, "", "Created task abc123-def (ok)", "id=abcdefg", 'x {"taskId": "Q1234567"}', `nothing ${UUID} here`, "CREATED TASK  zzzzzz", "paid=abcdefg", 'a "ID":"abcdef"', "task abc"];
    const args = [undefined, {}, { task_id: " " }, { task_id: 4, id: " x1 " }, { cardId: "c" }, { status: "todo", reason: " why " }, { status: "IN_PROGRESS", note: "n" }, { status: "review" }, { status: "done" }, { status: "backlog" }, { decision: "Reject it", message: "m" }, { verdict: "approve", comment: "c" }, { action: "send BACK", feedback: "f" }];
    await same("taskIdOf", args.flatMap((a) => results.map((r) => [a, r])), (a, r) => tool.taskIdOf(a ?? undefined, r ?? undefined));
    await same("taskToolCall", names.flatMap((n) => args.flatMap((a) => results.slice(0, 4).map((r) => [n, a, r]))));
  });
});
