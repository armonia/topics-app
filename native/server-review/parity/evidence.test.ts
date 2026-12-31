/**
 * The `evidence` group in Rust against the Bun code it comes from: the same
 * inputs to both, equal answers. The functions of other groups are the real Bun
 * ones on both sides; the model, the bridge and the camera are fakes.
 *
 *   cargo build --no-default-features --features evidence --manifest-path native/server-review/Cargo.toml
 *   bun test ./native/server-review/parity/evidence.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMBEDDED_MIGRATIONS } from "../../../scripts/lib/db/migrations-embedded";
import { decodePng, encodePng } from "../../../server/lib/png-pixels";
import { runGit } from "../../../scripts/lib/git/run-git";
import { createTopicPreviews, topicPreviewText } from "../../../server/routes/topics-preview";
import { CHEAP_MODEL } from "../../../server/services/backlog-triage";
import { renderDeliverySheet } from "../../../server/services/delivery-sheet";
import { buildDispatchAdmissionPreview } from "../../../server/services/dispatch-admission-preview";
import { imageShape } from "../../../server/services/image-shape";
import { holdsOwnEvidence, isDurablePreviewEvidence } from "../../../server/services/preview-own-evidence";
import {
  askIsAgentsOwn, buildClassifyPrompt, classifyAsk, makeClassifierAsk, MAX_TECHNICAL_BOUNCES, openQuestionOf, parseOwner, TECHNICAL_ASK_NOTE,
  technicalAskNote,
} from "../../../server/services/review-ask-classifier";
import { openReviewThread, readReviewThreadConfig, type ReviewThreadCard } from "../../../server/services/review-discord-thread";
import { askLocalFilesVerdict } from "../../../server/services/task-local-files-verdict";
import { createSharedCore } from "../../../server/services/tasks/shared-core";
import { createSharedPreviews } from "../../../server/services/tasks/shared-previews";
import * as sight from "../../../server/services/visual-ok-gate";
import {
  gitDiffNames, hasTouchedUiFiles, PROOF_WIDTHS, proofBaseRef, proofDirFor, writeVisualProof, type VisualProofDeps,
} from "../../../server/services/visual-proof";
import { compareOutsideZone, parseZone, pickBeforeAfter, readThreadMedia, runZoneCheck, ZONE_OUTSIDE_THRESHOLD } from "../../../server/services/visual-zone-check";
import { askClassNeedsPerson, parseAskClass, PERSON_ASK_CLASSES, SYSTEM_ASK_CLASS } from "../../../shared/ask-class";
import { capMode, isPersonSpeech, parseQuestionBlock, PREVIEW_CARD_MAX_RATIO, questionAsksHuman } from "../../../shared/board";
import { agentAuthor, canonicalAgentAuthor, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID } from "../../../shared/comment-author";
import { readableErrorText } from "../../../shared/error-text";
import { isAutoCapturedPreview, isDeliverySheetPath, isPreviewablePath } from "../../../shared/media-kind";
import { readableAnswers } from "../../../shared/open-questions";
import { duplicatePreviewNote } from "../../../shared/person-copy";
import { MACHINE_ROW_SQL } from "../../../shared/prompt-number";
import { type Ports, startDriver } from "./evidence.driver";

// `bun test` runs in UTC: a zone of its own shows that times without one are read as local on both sides.
process.env.TZ = "America/New_York";
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-evidence-")));
const template = join(root, "template.db");
let driver: ReturnType<typeof startDriver>;
let copies = 0;

const hex = (data: Uint8Array) => Buffer.from(data).toString("hex");

/** The real functions of the other groups. */
const REAL: Ports = {
  agentAuthor, canonicalAgentAuthor, isPersonSpeech, isDeliverySheetPath, isAutoCapturedPreview, isPreviewablePath, parseAskClass, askClassNeedsPerson,
  readableErrorText, readableAnswers, duplicatePreviewNote, imageShape, renderDeliverySheet, runGit,
  fileExists: existsSync,
  unnamedAgentIds: () => [UNKNOWN_AGENT_ID, UNIDENTIFIED_AGENT_ID],
  systemClass: () => SYSTEM_ASK_CLASS,
  personClasses: () => PERSON_ASK_CLASSES,
  blockAsksPerson: (text: string) => { const block = parseQuestionBlock(text); return block && questionAsksHuman(block); },
  machineRowSql: () => MACHINE_ROW_SQL,
  cardMaxRatio: () => PREVIEW_CARD_MAX_RATIO,
  decodePng: (bytes: string) => { const r = decodePng(Buffer.from(bytes, "hex")); return [r.width, r.height, hex(r.data)]; },
  encodePng: (width: number, height: number, data: string) => hex(encodePng({ width, height, data: Buffer.from(data, "hex") })),
};

const wire = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as unknown;
const rust = (name: string, args: unknown[], ports: Ports = {}) => driver.call(name, args, { ...REAL, ...ports });

/** The same call to both sides. */
async function same(name: string, args: unknown[], bun: unknown, ports: Ports = {}): Promise<unknown> {
  const got = await rust(name, args, ports);
  expect(got, `${name} ${JSON.stringify(args).slice(0, 300)}`).toEqual(wire(await bun));
  return got;
}

function freshDb(): string {
  const path = join(root, `copy-${copies++}.db`);
  copyFileSync(template, path);
  return path;
}

/** A row of the real schema: the required columns the case does not name get a filler of their own. */
function insert(db: Database, table: string, row: Record<string, unknown>): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number; dflt_value: unknown }>;
  const full: Record<string, unknown> = { ...row };
  for (const c of columns) if (c.notnull && c.dflt_value === null && full[c.name] == null) full[c.name] = `${c.name}-${String(row.id)}`;
  db.run(`INSERT INTO ${table} (${Object.keys(full).join(", ")}) VALUES (${Object.keys(full).map(() => "?").join(", ")})`, Object.values(full) as never[]);
}

beforeAll(() => {
  const db = new Database(template, { create: true });
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  db.run("PRAGMA foreign_keys = OFF");
  db.close();
  driver = startDriver();
});

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

test("the constants are the same", async () => {
  await same("constants", [], [TECHNICAL_ASK_NOTE, MAX_TECHNICAL_BOUNCES, PROOF_WIDTHS, ZONE_OUTSIDE_THRESHOLD]);
});

describe("evidence of the card's own", () => {
  test("what the auto-capture must not replace", async () => {
    const dir = join(root, "own");
    for (const folder of ["task-previews", "task-sheets", "folder.png"]) mkdirSync(join(dir, folder), { recursive: true });
    const file = (name: string, bytes = "x") => { writeFileSync(join(dir, name), bytes); return join(dir, name); };
    const paths = [
      file("shot.png"), file("empty.png", ""), file("clip.WEBM"), file("doc.pdf"), file("task-previews/a.png"), file("task-sheets/a.svg"),
      join(dir, "folder.png"), join(dir, "missing.png"), "", "   ", null, `  ${file("spaced.jpg")} `, `${file("query.png")}?v=1`,
    ];
    for (const path of paths) {
      await same("isDurablePreviewEvidence", [path], isDurablePreviewEvidence(path));
      for (const explain of [true, false]) await same("holdsOwnEvidence", [path, explain], holdsOwnEvidence(path, explain));
    }
  });
});

const REVIEW_AT = "2026-12-18T10:00:00.000Z";
const AFTER = "2026-12-18T11:00:00.000Z";
const LATER = "2026-12-18T12:00:00.000Z";
const VERDICT = "Verdetto: unire.\nbun test server/x.test.ts esce 0, mutazioni rosse su server/x.ts:42.";

describe("the sight-ok gate", () => {
  test("a plain yes, a question, a brief", async () => {
    const texts = [
      "ok", "K", "va bene", "Approva", "ok, va bene!", "ok a vista", "", "no", "ok ma sposta il bottone", "grazie", "sì", "SÌ.", "si si si", "okay okay",
      "ok\u00a0ok", "\ufeffok ", "o\u212a", "ok ".repeat(14), "ok ".repeat(13), "approvato, perfetto. ottimo!!", "s\u017f", null,
      "serve l'ok a vista", "Servono il tuo ok a vista e la foto", "Ok a vista: la pagina a 375", "book a vista", "ok a vistamente", "èok a vista",
      "(2) falso «ok a vista» per un checkout", 'il gate "serve ok a vista" scattava', "un “ok a vista” citato", "falso «ok» e poi l'ok a vista sul logo",
      "un « aperto\n- ok a vista sul video\npoi «citazione»", '"ok" a vista', 'ok "x" a vista', "«ok a vista\n»",
    ];
    for (const text of texts) {
      await same("asksSightOk", [text], sight.asksSightOk(text));
      await same("isSightOkYes", [text], sight.isSightOkYes(text));
      await same("briefAsksSightOk", [text ?? ""], sight.briefAsksSightOk(text ?? ""));
    }
    for (const files of [null, [], ["server/a.ts"], ["client/src/a.tsx"], ["x/client/src/a.tsx"]]) {
      for (const brief of ["plain", "ok a vista"]) await same("needsSightOk", [brief, files], sight.needsSightOk(brief, files));
    }
  });

  test("the credential of an agent", async () => {
    for (const headers of [{}, { authorization: "Bearer x" }, { authorization: " " }, { "x-daemon-token": "t" }, { "x-gateway-token": "t" }, { "x-agent-token": "t" }, { cookie: "x" }]) {
      await same("carriesAgentCredential", [headers], sight.carriesAgentCredential(new Headers(headers as Record<string, string>)));
    }
  });

  test("whose word counts", async () => {
    const thread = (over: object) => [{ author: "user", kind: "comment", content: "ok", createdAt: AFTER, ...over }];
    const threads = [
      thread({}), thread({ createdAt: "2026-12-18T09:00:00.000Z" }), thread({ createdAt: REVIEW_AT }), thread({ createdAt: null }), thread({ kind: "status" }),
      thread({ kind: "service" }), thread({ quiet: true }), thread({ author: "agent:one" }), thread({ author: "system" }), thread({ author: "guest:device-1" }),
      thread({ author: " Owner " }), thread({ author: null }), [],
    ];
    for (const at of [REVIEW_AT, null, ""]) {
      for (const comments of threads) {
        for (const list of [[], ["owner"], ["user", "x"]]) await same("hasSightOk", [at, comments, list], sight.hasSightOk(at, comments, list));
      }
    }
    const before = process.env.TOPICS_SIGHT_OK_APPROVERS;
    process.env.TOPICS_SIGHT_OK_APPROVERS = " Owner ,, other";
    expect(sight.hasSightOk(null, thread({ author: "OWNER" }))).toBe(await rust("hasSightOk", [null, thread({ author: "OWNER" }), await rust("approversFrom", [" Owner ,, other"])]) as boolean);
    if (before === undefined) delete process.env.TOPICS_SIGHT_OK_APPROVERS;
    else process.env.TOPICS_SIGHT_OK_APPROVERS = before;
  });

  test("the evidence a verdict names", async () => {
    const texts = [
      VERDICT, "nothing", null, "see a/b/c.ts:10:4 and ./x.ts:1, http://host.com:8080/x", "file.ts:12abc", "-x.ts:3 /abs/path/file.rs:77.", "è.ts:5 èa.ts:6",
      "bun run  test, vitest; npm test. go test cargo test deno testing", "Mutazioni, mutants mutation mutante mutanti MUTATIONS", "a.ts:1 a.ts:1 b.ts:2 c.ts:3 d.ts:4 e.ts:5 f.ts:6",
      "a.verylong:3 a.b.c:9 ..x:1 x..ts:4", "1.2.3:4 pytest_x jest",
    ];
    for (const text of texts) await same("nonVisualEvidenceOf", [text], sight.nonVisualEvidenceOf(text));
  });

  type Card = Parameters<typeof sight.delegatedSightOfCard>[0];
  const say = (author: string, content: string, createdAt = AFTER, over: object = {}) => ({ id: `${author}-${createdAt}`, author, content, createdAt, ...over });
  const card = (task: object = {}, comments: object[] = []): Card => ({
    task: { status: "review", text: "Detached windows", assignedTopicId: "author-topic", deliveryCommit: "abc123456789", checksState: "pass", checksCommit: "abc123456789", reviewAt: REVIEW_AT, previewImage: null, ...task },
    comments: [say("agent:author-topic", "Delivery", REVIEW_AT, { kind: "delivery" }), ...comments],
  }) as Card;
  const one = say("agent:reviewer-1", VERDICT);
  const cards: Array<[string, Card]> = [
    ["granted", card({}, [one])],
    ["checks not measured", card({ checksState: null, checksCommit: null }, [one])],
    ["red on the delivered commit", card({ checksState: "fail" }, [one])],
    ["red on a short form of it", card({ checksState: "fail", checksCommit: "ABC1234" }, [one])],
    ["red on nobody knows what", card({ checksState: "fail", checksCommit: null }, [one])],
    ["red on an older commit", card({ checksState: "fail", checksCommit: "deadbeef0000" }, [one])],
    ["no commit", card({ deliveryCommit: null }, [one])],
    ["a commit too short", card({ deliveryCommit: "abc" }, [one])],
    ["verdict of the author", card({}, [say("agent: author-topic", VERDICT)])],
    ["verdict of a second delivery author", card({}, [say("agent:two", "x", AFTER, { kind: "delivery" }), say("agent:two", VERDICT, LATER)])],
    ["verdict of nobody", card({}, [say("agent:unknown", VERDICT), say("AGENT:Unidentified", VERDICT), say("agent", VERDICT)])],
    ["the brief asks for an eye", card({ description: "serve occhio umano" }, [one])],
    ["the brief quotes it", card({ description: "la regola «occhio umano» è di prima" }, [one])],
    ["a reviewer asks for an eye", card({}, [one, say("agent:two", "this needs a human eye")])],
    ["the author asks for an eye", card({}, [one, say("agent:author-topic", "this needs a human eye")])],
    ["no proof", card({}, [say("agent:one", "Verdetto: unire")])],
    ["an image on the thread", card({}, [say("agent:one", "**Verdetto**: unire", AFTER, { media: ["/m/a.PNG", "/m/log.txt", "/m/a.PNG"] })])],
    ["the preview", card({ previewImage: "/m/clip.webm?x=1" }, [say("agent:one", "> verdict - merge")])],
    ["withdrawn", card({}, [one, say("agent:reviewer-1", "Verdetto: rimandare", LATER)])],
    ["two verdicts in one comment", card({}, [say("agent:one", "Verdetto: rimandare\nVerdetto: unire a.ts:1")])],
    ["two reviewers, the first speaks again", card({}, [say("agent:one", VERDICT), say("agent:two", "Verdict: merge b.ts:9"), say("agent:one", "Verdetto: unire c.ts:7", LATER)])],
    ["one against", card({}, [one, say("agent:two", "Verdetto: rimandare")])],
    ["a sentence that mentions it", card({}, [say("agent:one", "il verdetto: unire a.ts:1")])],
    ["an accented word", card({}, [say("agent:one", "Verdetto: unireà a.ts:1")])],
    ["before the review", card({}, [say("agent:one", VERDICT, "2026-12-18T09:00:00.000Z")])],
    ["no review time", card({ reviewAt: null }, [one])],
    ["a status row", card({}, [say("agent:one", VERDICT, AFTER, { kind: "status" })])],
  ];
  for (const [name, got] of cards) {
    test(`delegated: ${name}`, async () => {
      await same("delegatedSightOfCard", [got], sight.delegatedSightOfCard(got));
    });
  }

  test("the hold, with the files read, unread and unknown", async () => {
    const ui = async () => ["client/src/a.tsx"];
    const files: Array<undefined | (() => Promise<string[] | null>)> = [undefined, ui, async () => ["server/a.ts"], async () => null, async () => { throw new Error("no commit"); }];
    const shapes: Array<Card | null> = [
      null, card(), card({ status: "done" }), card({ landIntent: "human" }), card({ deliveryCommit: null }), card({ text: "ok a vista" }), card({}, [one]),
      card({}, [say("user", "ok")]), card({ text: "ok a vista" }, [one]),
    ];
    for (const got of shapes) {
      for (const read of files) {
        for (const enabled of [null, false, true]) {
          for (const breaks of [false, true]) {
            const traced: unknown[][] = [[], []];
            const trace = (side: number) => (d: unknown) => { traced[side]!.push(wire(d)); if (breaks) throw new Error("no trace"); };
            await same(
              "sightOkHoldOf", [got, "card-1", !!read, enabled],
              sight.sightOkHoldOf(got, "card-1", read, enabled === null ? undefined : { enabled, trace: trace(0) }),
              { deliveryFiles: () => read!(), trace: trace(1) },
            );
            expect(traced[1]).toEqual(traced[0]);
          }
        }
      }
    }
  });
});

describe("the review question", () => {
  const questions = [
    "Should I translate the strings with AI or hand them to the translators?", "The customer asks for a refund: do I issue it?", "", "   ", `${"x".repeat(1499)}😀tail`, "è ".repeat(900),
  ];

  test("prompt, answer, note", async () => {
    for (const q of questions) {
      // Half of a pair reaches the model as U+FFFD: the wire carries UTF-8.
      await same("buildClassifyPrompt", [q], Buffer.from(buildClassifyPrompt(q)).toString());
      await same("technicalAskNote", [q], Buffer.from(technicalAskNote(q)).toString());
    }
    for (const a of ["AGENT", "agent\nx", "**Agent**", "agents", "PERSON", "", "the agent", "  - AGENT.", "agent_x", "èagent"]) await same("parseOwner", [a], parseOwner(a));
    for (const ask of [null, "", " ", "x"]) for (const by of [null, "agent", "user"]) await same("askIsAgentsOwn", [ask, by], askIsAgentsOwn(ask, by));
  });

  test("the question on the card or in the last block", async () => {
    const comments = [
      null, "no block", "```question\nWhich way?\n- one\n- two\n```", "```question\nDone\n- Landa su main\n```", "```question\nDone\n- Landa su main\n- Try again\n```", "```question```",
      "```question   \n```", "```questions\nWhich?\n```", "a ```question Which? - a - b``` b", "```question\r\nWhich?\r\n- a\r\n```", "```question\n- only\n- options\n```", "```question\nnever closed",
    ];
    for (const field of [null, " ", " from the field "]) for (const c of comments) await same("openQuestionOf", [field, c], openQuestionOf(field, c));
  });

  test("who answers, with every kind of model", async () => {
    const providers = [null, { name: "claude-code", connected: true }, { name: "other", connected: true }, { name: "claude-code", connected: false }];
    const answers = [async () => "AGENT", async () => "PERSON", async () => null, async () => { throw new Error("down"); }];
    for (const q of ["Which order?", " "]) {
      for (const cls of [null, "technical", " Money ", "system", "nonsense", ""]) {
        for (const provider of providers) {
          for (const answer of answers) {
            const asked: unknown[][] = [[], []];
            const bun = classifyAsk(q, cls, { ask: makeClassifierAsk((() => provider && {
              ...provider,
              complete: async (messages: Array<{ content: string }>, options: unknown) => { asked[0]!.push(wire([provider.name, messages[0]!.content, options])); return { content: await answer() }; },
            }) as never) });
            await same("classifyAsk", [q, cls], bun, {
              connectedProvider: () => provider?.connected ? provider.name : null,
              cheapModel: (name: string) => CHEAP_MODEL[name] ?? null,
              complete: (...call: unknown[]) => { asked[1]!.push(wire(call)); return answer(); },
            });
            expect(asked[1]).toEqual(asked[0]);
          }
        }
      }
    }
  });
});

test("the verdict on files of this machine", async () => {
  const tasks = [{ text: "Fix \"it\"\n\u2028", description: null }, { text: `${"t".repeat(399)}😀`, description: `${"d".repeat(3999)}😀 more` }, { text: "x", description: "tab\t\u0001 /home" }];
  const answers = ['{"touchesLocalFiles": true}', '```json\n{"touchesLocalFiles":false}\n```', "```\n{\"touchesLocalFiles\":true}```", '{"touchesLocalFiles":"yes"}', "{}", "null", "[]", "3", "maybe", "", null];
  for (const task of tasks) {
    for (const effort of [undefined, "low"]) {
      for (const answer of answers) {
        const asked: unknown[][] = [[], []];
        const bun = askLocalFilesVerdict(task, { provider: "p", model: "m", effort, complete: async (prompt, options, provider) => { asked[0]!.push(wire([provider, prompt, options])); if (answer === null) throw new Error("down"); return answer; } });
        await same("askLocalFilesVerdict", [task.text, task.description, "p", "m", effort ?? null], bun, {
          complete: (...call: unknown[]) => { asked[1]!.push(wire(call)); if (answer === null) throw new Error("down"); return answer; },
        });
        expect(asked[1]).toEqual(asked[0]);
      }
    }
  }
});

test("the admission preview, reading by reading", async () => {
  const verdict = (over: object = {}) => ({
    admit: true, state: {}, blockedBy: null, firstAgentExempt: false, usedCoreUnits: 1.5, usableCoreUnits: 6, budgetCoreUnits: 6, costCoreUnits: 0.25, costMemGB: 1.5, freeQuotaMemGB: null, pendingAdmissions: 1, ...over,
  });
  const fail = () => { throw new Error("no reading"); };
  const base = {
    drainBlock: () => null as string | null, frozenCount: () => 0, floorVerdict: (): unknown => ({ reason: null, kind: null, memoryFirstCardExempt: false }),
    globalCap: (): unknown => ({ auto: true, max: 2, mode: "resources" }), budgetVerdict: (): unknown => ({ verdict: verdict(), mem: { ourMemGB: 4, usableMemGB: 20 } }),
    projectPaused: () => false, memoryClause: (): unknown => null,
  };
  const overrides: Array<Partial<Record<keyof typeof base, () => unknown>>> = [
    {}, { projectPaused: () => true }, { projectPaused: fail }, { drainBlock: () => "restart" }, { drainBlock: () => "" }, { drainBlock: fail },
    { floorVerdict: () => ({ reason: "disk", kind: "disk", memoryFirstCardExempt: false }) }, { floorVerdict: fail }, { floorVerdict: () => null },
    { floorVerdict: () => ({ reason: null, kind: null, memoryFirstCardExempt: true }) }, { globalCap: () => ({ auto: true, max: 2 }) }, { globalCap: fail },
    { globalCap: () => ({ mode: "count" }), floorVerdict: () => ({ reason: null, memoryFirstCardExempt: true }) },
    { budgetVerdict: () => null }, { budgetVerdict: () => null, floorVerdict: () => ({ reason: null, memoryFirstCardExempt: true }) }, { budgetVerdict: fail },
    { frozenCount: () => 2 }, { frozenCount: () => 2, floorVerdict: () => ({ reason: null, memoryFirstCardExempt: true }) }, { frozenCount: fail },
    { budgetVerdict: () => ({ verdict: verdict({ admit: false, blockedBy: "memory", freeQuotaMemGB: 0.5 }), mem: { ourMemGB: 9, usableMemGB: 8 } }), memoryClause: () => "footprint", frozenCount: fail },
    { budgetVerdict: () => ({ verdict: verdict({ firstAgentExempt: true }), mem: { ourMemGB: 9, usableMemGB: 8 } }) }, { memoryClause: fail },
  ];
  for (const over of overrides) {
    const deps = { ...base, ...over };
    await same("buildDispatchAdmissionPreview", [], buildDispatchAdmissionPreview(deps as never), { ...deps, countsResources: (cap: never) => capMode(cap) === "resources" });
  }
});

describe("the review thread", () => {
  const env = {
    TOPICS_REVIEW_THREAD_CHANNELS: JSON.stringify({ Proj: " 100 ", "my slug": "200", empty: " ", number: 5 }),
    TOPICS_REVIEW_THREAD_COMMAND: "  bridge   --flag ", TOPICS_REVIEW_THREAD_OWNER: "42", TOPICS_REVIEW_THREAD_CARD_URL: "https://topics.test/card/{id}?again={id}",
  };

  test("the configuration", async () => {
    for (const vars of [env, {}, { TOPICS_REVIEW_THREAD_CHANNELS: "not json" }, { TOPICS_REVIEW_THREAD_CHANNELS: "null" }, { TOPICS_REVIEW_THREAD_CHANNELS: '["7"]' }, { TOPICS_REVIEW_THREAD_CHANNELS: '"text"' }]) {
      await same("readReviewThreadConfig", [vars], readReviewThreadConfig(vars as never));
    }
  });

  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const old = new Date(Date.now() - 100 * 3_600_000).toISOString();
  type Thread = { chat: string; thread: string };
  interface Scene { card?: Partial<ReviewThreadCard>; env?: object; threads?: Record<string, Thread[]>; opens?: Thread; code?: number; breaks?: boolean; linked?: string; siblingAt?: string; project?: [string, string | null, string | null]; noTopics?: boolean; missing?: boolean }
  const scenes: Record<string, Scene> = {
    "opens a thread and links its topic": { opens: { chat: "100", thread: "t-new" } },
    "the bridge says no chat": { opens: { chat: "", thread: "t-new" } },
    "the bridge failed": { code: 1 },
    "the bridge did not start": { breaks: true },
    "the thread never showed up": {},
    "no topic map": { opens: { chat: "100", thread: "t-new" }, noTopics: true },
    "the card has a thread already": { threads: { "card-1": [{ chat: "100", thread: "x" }, { chat: "100", thread: "t-old" }] } },
    "its topic is not known yet": { threads: { "card-1": [{ chat: "9", thread: "nowhere" }] } },
    "a sibling's thread": { threads: { "card-2": [{ chat: "100", thread: "t-old" }] }, siblingAt: recent },
    "a sibling too old": { threads: { "card-2": [{ chat: "100", thread: "t-old" }] }, siblingAt: old, opens: { chat: "100", thread: "t-new" } },
    "off": { env: {} },
    "no question": { card: { humanAsk: null } },
    "a technical question": { card: { humanAskClass: "technical" } },
    "no class": { card: { humanAskClass: null } },
    "already linked by the caller": { card: { channelTopicId: "topic-old" } },
    "linked meanwhile": { linked: "topic-old" },
    "the card is gone": { missing: true },
    "no channel": { project: ["other", "Nope", null] },
    "no project": { card: { projectId: null } },
    "channel by slug": { project: ["other", "Nope", "MY SLUG"], opens: { chat: "200", thread: "t-new" } },
    "channel by name": { project: ["other", "proj", null], opens: { chat: "100", thread: "t-new" } },
    "noise, recommendation and an image": {
      opens: { chat: "100", thread: "t-new" },
      card: {
        text: `  A   title\n that is ${"long ".repeat(30)}`, previewImage: "/m/a.png",
        humanAsk: "Do we publish it?\r\n$ git status\nexit code 1\ncommit abcdef1234\n  at foo\nsee a.ts\n\nIt costs nothing.\nConsigliata:  yes, on Monday \nrecommended: no",
      },
    },
    "a long question, a noisy recommendation": { opens: { chat: "100", thread: "t-new" }, card: { humanAsk: `${"word ".repeat(80)}\nConsigliata: git push` } },
    "a question of noise only": { opens: { chat: "100", thread: "t-new" }, card: { humanAsk: "$ ls\n> x", humanAskClass: "money" }, env: { ...env, TOPICS_REVIEW_THREAD_OWNER: "", TOPICS_REVIEW_THREAD_CARD_URL: "" } },
  };

  function stage(scene: Scene): { db: Database; path: string; card: ReviewThreadCard } {
    const path = freshDb();
    const db = new Database(path);
    const [project, name, slug] = scene.project ?? ["proj", null, null];
    insert(db, "projects", { id: project, name, slug });
    for (const key of ["new", "old", "200"]) insert(db, "topics", { id: `topic-${key}`, session_key: `key-${key}` });
    const add = (id: string, topic: string | null, at: string) =>
      db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, channel_topic_id) VALUES (?, ?, 'x', 'review', ?, ?, ?)", [id, project, at, at, topic]);
    if (!scene.missing) add("card-1", scene.linked ?? null, recent);
    if (scene.siblingAt) add("card-2", "topic-old", scene.siblingAt);
    return { db, path, card: { id: "card-1", text: "A card", projectId: project, humanAsk: "Do we publish it?", humanAskClass: "public", channelTopicId: null, previewImage: null, ...scene.card } };
  }

  const uuidless = (argv: string[]) => argv.map((a) => a.replace(/^nuovo:[0-9a-f-]{36}:/, "nuovo:<uuid>:"));

  for (const [name, scene] of Object.entries(scenes)) {
    test(name, async () => {
      const bridge = join(root, `bridge-${copies}`);
      mkdirSync(bridge);
      if (!scene.noTopics) {
        writeFileSync(join(bridge, "topics.json"), JSON.stringify({
          "discord:100:t-new": { sessionKey: "key-new" }, "discord:100:t-old": { sessionKey: "key-old" }, "discord:200:t-new": { sessionKey: "key-200" }, "discord:100:": { sessionKey: "key-old" },
        }));
      }
      const before = process.env.JARVIS_CHANNELS_DB;
      process.env.JARVIS_CHANNELS_DB = join(bridge, "channels.sqlite");
      const vars = scene.env ?? env;
      const world = () => {
        const threads: Record<string, Thread[]> = structuredClone(scene.threads ?? {});
        const ran: string[][] = [];
        return {
          ran,
          threadsOf: (id: string) => threads[id] ?? [],
          run: async (argv: string[]) => {
            ran.push(uuidless(argv));
            if (scene.breaks) throw new Error("ENOENT");
            if (scene.opens) (threads["card-1"] ??= []).push(scene.opens);
            return { code: scene.code ?? 0 };
          },
        };
      };
      try {
        const [bunSide, rustSide] = [stage(scene), stage(scene)];
        const [bunWorld, rustWorld] = [world(), world()];
        const settle = (p: Promise<unknown>) => p.then((value) => ({ value: value ?? null }), () => ({ threw: true }));
        const bun = await settle(openReviewThread(bunSide.db, bunSide.card, { config: readReviewThreadConfig(vars as never), run: bunWorld.run, threadsOf: bunWorld.threadsOf }));
        const got = await settle(rust("openReviewThread", [rustSide.path, rustSide.card, vars, false], {
          channelsDbPath: () => process.env.JARVIS_CHANNELS_DB, readCardThreads: rustWorld.threadsOf, run: async (argv: string[]) => (await rustWorld.run(argv)).code,
          linkCardTopic: (card: string, topic: string) => void rustSide.db.run("UPDATE tasks SET channel_topic_id = ? WHERE id = ? AND channel_topic_id IS NULL", [topic, card]),
        }));
        expect(got).toEqual(bun);
        expect(rustWorld.ran).toEqual(bunWorld.ran);
        const rows = (db: Database) => db.query("SELECT id, channel_topic_id FROM tasks ORDER BY id").all();
        expect(rows(rustSide.db)).toEqual(rows(bunSide.db));
        bunSide.db.close();
        rustSide.db.close();
      } finally {
        if (before === undefined) delete process.env.JARVIS_CHANNELS_DB;
        else process.env.JARVIS_CHANNELS_DB = before;
      }
    });
  }

  test("the real command: its exit code, a program that is not there", async () => {
    const settle = (p: Promise<unknown>) => p.then((value) => ({ value: value ?? null }), () => ({ threw: true }));
    for (const command of ["true", "false", "/nowhere/bridge"]) {
      const [bunSide, rustSide] = [stage({}), stage({})];
      const vars = { ...env, TOPICS_REVIEW_THREAD_COMMAND: command };
      const threads = [{ chat: "100", thread: "nowhere" }];
      const bun = await settle(openReviewThread(bunSide.db, bunSide.card, { config: readReviewThreadConfig(vars as never), threadsOf: () => threads }));
      expect(await settle(rust("openReviewThread", [rustSide.path, rustSide.card, vars, true], { channelsDbPath: () => join(root, "none.sqlite"), readCardThreads: () => threads }))).toEqual(bun);
    }
  });
});

const png = (width: number, height: number, paint: (x: number, y: number) => number[]) => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([...paint(x, y), 255], (y * width + x) * 4);
  return { width, height, data };
};

describe("the board's previews", () => {
  test("the text on the card and the rejected paths", async () => {
    const { previewOf } = createSharedPreviews(new Database(template), createSharedCore(new Database(template), {} as never), { DESCRIPTION_PREVIEW_CHARS: 240 } as never);
    const long = "A preamble that says very little and goes on for more than eighty characters before the list.";
    for (const text of ["", "  short", `${long}\n - one\n - two`, `${long}\n1. one`, `${long}\n2) one`, `${long} - not a list`, `Three things:\n- one`, `${long}\n\n\n• one`, "😀".repeat(300), `${"a".repeat(239)}😀b`, `\n- first`, `${long}\n-nospace`, `${"😀".repeat(40)}\n- one`]) {
      await same("previewOf", [text], previewOf(text));
    }
    const { rejectedPaths } = createSharedPreviews(new Database(template), createSharedCore(new Database(template), {} as never), { DESCRIPTION_PREVIEW_CHARS: 240 } as never);
    for (const raw of [null, "", "[]", '["/a",3,"/b"]', "{}", "broken", "null"]) await same("rejectedPaths", [raw], rejectedPaths(raw));
  });

  const NOW = "2026-12-20T10:00:00.000Z";
  const media = () => {
    const dir = join(root, "media");
    if (existsSync(dir)) return dir;
    for (const folder of ["task-previews", "task-sheets", "dir.png"]) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, "wide.png"), encodePng(png(20, 10, () => [1, 2, 3])));
    writeFileSync(join(dir, "twin.png"), encodePng(png(20, 10, () => [1, 2, 3])));
    writeFileSync(join(dir, "other.png"), encodePng(png(20, 10, () => [9, 2, 3])));
    writeFileSync(join(dir, "tall.png"), encodePng(png(8, 13, () => [1, 1, 1])));
    writeFileSync(join(dir, "tall2.png"), encodePng(png(8, 17, () => [1, 1, 1])));
    writeFileSync(join(dir, "diagram.svg"), '<svg viewBox="0 0 100 50"></svg>');
    writeFileSync(join(dir, "clip.webm"), "video");
    writeFileSync(join(dir, "empty.png"), "");
    writeFileSync(join(dir, "task-previews/auto.png"), encodePng(png(20, 10, () => [1, 2, 3])));
    writeFileSync(join(dir, "task-sheets/old.svg"), "<svg/>");
    return dir;
  };
  interface Board { preview?: string; status?: string; rejected?: string; media?: Array<string[] | string>; other?: string; retired?: boolean; children?: string[]; labels?: string[]; sheets?: "none" | "null" | "throws" }
  const m = (...names: string[]) => names.map((n) => join(root, "media", n));
  const boards: Record<string, () => Board> = {
    "the newest attachment wins": () => ({ media: [m("other.png"), m("wide.png")] }),
    "the first of a comment wins": () => ({ media: [m("diagram.svg", "wide.png")] }),
    "a video is never too tall": () => ({ media: [m("clip.webm")] }),
    "a tall image leaves a note, the next one is taken": () => ({ media: [m("tall.png", "wide.png")] }),
    "only tall images": () => ({ media: [m("tall.png"), m("tall2.png")] }),
    "a pdf, a relative path, a missing file": () => ({ media: [["/x/a.pdf", "rel.png", "/missing.png"], "broken", '{"a":1}'] }),
    "rejected paths stay out": () => ({ media: [m("wide.png", "other.png")], rejected: JSON.stringify(m("wide.png")), retired: true }),
    "a duplicate somebody attached": () => ({ media: [m("wide.png")], other: m("twin.png")[0], retired: true }),
    "a duplicate automatic shot": () => ({ media: [m("task-previews/auto.png")], other: m("twin.png")[0] }),
    "an automatic shot of its own": () => ({ media: [m("task-previews/auto.png")], other: m("other.png")[0] }),
    "a sheet gives way": () => ({ preview: m("task-sheets/old.svg")[0], media: [m("wide.png")] }),
    "a sheet is drawn again": () => ({ preview: m("task-sheets/old.svg")[0], children: ["done", "todo"], labels: ["zeta", "alpha"] }),
    "somebody's evidence stays": () => ({ preview: m("other.png")[0], media: [m("wide.png")] }),
    "not in review": () => ({ status: "in_progress", media: [m("wide.png")] }),
    "nothing attached": () => ({}),
    "no sheets here": () => ({ sheets: "none", media: [m("tall.png")] }),
    "the sheet is not written": () => ({ sheets: "null" }),
    "the sheet fails": () => ({ sheets: "throws", media: [m("tall.png")] }),
  };

  function side(board: Board) {
    media();
    const path = freshDb();
    const db = new Database(path);
    db.run("PRAGMA foreign_keys = OFF");
    const task = (id: string, status: string, preview: string | null, parent: string | null) =>
      db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at, preview_image, parent_task_id) VALUES (?, 'p', ?, ?, 'a', 'a', ?, ?)", [id, `Title of ${id}`, status, preview, parent]);
    task("card", board.status ?? "review", board.preview ?? null, null);
    if (board.other) task("other", "done", board.other, null);
    (board.children ?? []).forEach((status, i) => task(`child-${i}`, status, null, "card"));
    db.run("UPDATE tasks SET preview_rejected = ?, preview_retired_at = ?, preview_retired_reason = ?, delivery_branch = 'topics/x', delivery_files_changed = 3, delivery_insertions = 10 WHERE id = 'card'", [board.rejected ?? null, board.retired ? "t" : null, board.retired ? "false" : null]);
    for (const label of board.labels ?? []) insert(db, "task_labels", { task_id: "card", label });
    (board.media ?? []).forEach((files, i) =>
      db.run("INSERT INTO task_comments (id, task_id, author, content, kind, media, created_at) VALUES (?, 'card', 'agent:x', ?, 'comment', ?, ?)", [`c${i}`, `word ${i}`, typeof files === "string" ? files : JSON.stringify(files), `2026-12-19T0${i}:00:00.000Z`]));
    let ids = 0;
    const sheets: string[] = [];
    const writeDeliverySheet = (_id: string, svg: string) => {
      sheets.push(svg);
      if (board.sheets === "throws") throw new Error("disk full");
      return board.sheets === "null" ? null : join(root, "media/task-sheets/new.svg");
    };
    const core = createSharedCore(db, { now: () => NOW, uuid: () => `id-${ids++}`, ...(board.sheets === "none" ? {} : { writeDeliverySheet }) } as never);
    const ports: Ports = {
      reviewNote: core.reviewNote, lastWordOfThread: core.lastWordOfThread, drawsSheets: () => !!core.writeDeliverySheet, writeDeliverySheet,
      setSheetPreview: (id: string, file: string) => void db.run("UPDATE tasks SET preview_image = ?, updated_at = ? WHERE id = ?", [file, NOW, id]),
      setPromotedPreview: (id: string, file: string) => void db.run("UPDATE tasks SET preview_image = ?, preview_retired_at = NULL, preview_retired_reason = NULL, updated_at = ? WHERE id = ?", [file, NOW, id]),
    };
    const rows = () => [db.query("SELECT * FROM tasks ORDER BY id").all(), db.query("SELECT * FROM task_comments ORDER BY id").all(), sheets];
    return { path, db, core, ports, rows, previews: createSharedPreviews(db, core, { DESCRIPTION_PREVIEW_CHARS: 240 } as never) };
  }

  for (const [name, make] of Object.entries(boards)) {
    for (const action of ["promoteReviewPreview", "ensureDeliverySheet"] as const) {
      test(`${action}: ${name}`, async () => {
        media();
        const [bunSide, rustSide] = [side(make()), side(make())];
        for (let round = 0; round < 2; round++) {
          bunSide.previews[action]("card");
          await rust(action, [rustSide.path, "card"], rustSide.ports);
          expect(rustSide.rows()).toEqual(bunSide.rows());
        }
        const images = await rust("previewImagesFor", [rustSide.path, ["card", "other", "none"]]);
        expect(images).toEqual(Object.fromEntries(bunSide.previews.previewImagesFor(["card", "other", "none"])));
        bunSide.db.close();
        rustSide.db.close();
      });
    }
  }

  test("duplicates: asked and noted, on a file changed in between", async () => {
    media();
    const board: Board = { other: m("twin.png")[0] };
    const [bunSide, rustSide] = [side(board), side(board)];
    for (const file of [...m("wide.png", "other.png", "twin.png", "empty.png", "dir.png"), "/missing.png"]) {
      await same("duplicatePreviewOf", [rustSide.path, "card", file], bunSide.previews.duplicatePreviewOf("card", file), rustSide.ports);
      await same("noteDuplicatePreview", [rustSide.path, "card", file], bunSide.previews.noteDuplicatePreview("card", file), rustSide.ports);
    }
    expect(rustSide.rows()).toEqual(bunSide.rows());
    writeFileSync(m("other.png")[0]!, readFileSync(m("twin.png")[0]!));
    await same("duplicatePreviewOf", [rustSide.path, "card", m("other.png")[0]], bunSide.previews.duplicatePreviewOf("card", m("other.png")[0]!), rustSide.ports);
    expect(await rust("noteDuplicatePreview", [rustSide.path, "card", m("other.png")[0]], { ...rustSide.ports, reviewNote: () => { throw new Error("locked"); } })).toBe(true);
  });

  test("the carousel stops at eight, without repetitions, in the order of the thread", async () => {
    const files = Array.from({ length: 12 }, (_, i) => `/m/${i}.png`);
    const { path, previews } = side({ media: [["/m/0.png", "/m/0.png", 3 as never, "/m/a.pdf"], "null", files], rejected: '["/m/2.png"]' });
    await same("previewImagesFor", [path, ["card", "card"]], Object.fromEntries(previews.previewImagesFor(["card", "card"])));
    await same("previewImagesFor", [path, []], {});
  });

  test("an old schema without the newer columns", async () => {
    const path = join(root, "old.db");
    const db = new Database(path, { create: true });
    db.run("CREATE TABLE tasks (id TEXT, status TEXT, text TEXT, preview_image TEXT, updated_at TEXT)");
    db.run("CREATE TABLE task_comments (id TEXT, task_id TEXT, media TEXT, created_at TEXT)");
    db.run("INSERT INTO tasks (id, status) VALUES ('card', 'review')");
    db.run("INSERT INTO task_comments VALUES ('c', 'card', '[\"/m/1.png\"]', 'x')");
    const previews = createSharedPreviews(db, createSharedCore(db, {} as never), { DESCRIPTION_PREVIEW_CHARS: 240 } as never);
    await same("previewImagesFor", [path, ["card"]], Object.fromEntries(previews.previewImagesFor(["card"])));
  });
});

describe("the last line of a chat", () => {
  const texts = [
    "Answer to open question 60b8b805 «Ship today?»: Yes", "Answer to open question 60b8b805 «Ship to", "Ecco la patch:\n```ts\nconst x = 1;\n```\nProvala.", "Guarda qui:\n```sh\nrm -rf /tmp/x",
    "prima riga\n\n   seconda   riga\t\tterza", "## Titolo\n- primo\n1. secondo\n> citato", "> > citato\n## # x\n1. 2. x", "ho chiamato mcp__topics__browser_navigate su session_key", "**fatto** in *fretta*", "conta 2 * 3 * 4 celle",
    "vedi [il report](https://esempio.test/x?y=1) e `foo.ts`", "![grafico](/media/a.png) ecco", "fatto\n---\ndettagli\r\n***\r\nfine\u2028- voce", "<system-reminder>non dirlo</system-reminder> ciao", "```\nrm -rf /\n```", "a".repeat(500), "ok",
    `Ecco:\n${"parola ".repeat(60)}`, '⚠️ API 429: {"type":"error"} (retried)', "API 503: {}", 'Passa {"message":"ciao"} al webhook.', "*a* **b** ~~c~~ *d e* * f*", "    - indented\n\t- tab", `${"x".repeat(118)} y z`, `${"è".repeat(119)}😀`, "$1 $& [a$1](b)", "\ufeffbom\u00a0nbsp\u0085nel", "",
  ];

  test("the pruning, once and twice", async () => {
    for (const text of texts) {
      const once = await same("topicPreviewText", [text], topicPreviewText(text)) as string;
      await same("topicPreviewText", [once], topicPreviewText(once));
    }
  });

  const seed = (path: string, topics: number) => {
    const db = new Database(path);
    db.run("PRAGMA foreign_keys = OFF");
    db.run("PRAGMA journal_mode = WAL");
    let ids = 0;
    const say = (key: string, over: object) => {
      const row = { id: `m${ids++}`, session_key: key, role: "assistant", content: "hello", timestamp: "2026-12-11T10:00:00.123Z", sort_order: ids, partial: 0, blocks: null, ...over };
      insert(db, "messages", row);
    };
    for (let i = 0; i < topics; i++) {
      insert(db, "topics", { id: `t${i}`, session_key: `k${i}`, archived: i % 7 === 3 ? 1 : 0 });
      say(`k${i}`, { role: i % 2 ? "user" : "assistant", content: texts[i % texts.length] || "filled", timestamp: ["2026-12-11T10:00:00.123Z", "2026-12-11 10:00:00", "2026-12-11", "2026-12-11T10:00:00+02:00", "never", "2026-07-11T10:00:00"][i % 6] });
      if (i % 5 === 0) say(`k${i}`, { content: "```\nonly code\n```" });
      if (i % 5 === 1) say(`k${i}`, { content: "half", partial: 1 });
      if (i % 5 === 2) say(`k${i}`, { content: "[Chat messages since your last reply: x", role: "user" });
      if (i % 5 === 3) say(`k${i}`, { content: "Objective still open", role: "user", blocks: '[{"kind":"goal-nudge"}]' });
      if (i % 5 === 4) say(`k${i}`, { content: "   " });
    }
    for (const id of ["code", "silent"]) insert(db, "topics", { id, session_key: id });
    say("code", { content: "too far back" });
    for (let i = 0; i < 6; i++) say("code", { content: "```\nonly code\n```" });
    return { db, say };
  };

  test("every topic of a database, live and archived, and after a write", async () => {
    const path = freshDb();
    const { db, say } = seed(path, 120);
    const { topicPreviewsPayload } = createTopicPreviews(db);
    for (const archived of [false, true]) {
      const got = await same("topicPreviewsPayload", [path, archived], topicPreviewsPayload(archived)) as object;
      expect(Object.keys(got)).toEqual(Object.keys(await topicPreviewsPayload(archived)));
    }
    // Within the cache's life: an edit in place, then a chat deleted and its rowids reused.
    db.run("UPDATE messages SET content = 'edited' WHERE session_key = 'k0'");
    await same("topicPreviewsPayload", [path, false], topicPreviewsPayload(false));
    db.run("DELETE FROM messages WHERE session_key = 'code'");
    say("silent", { content: "now it speaks" });
    const last = await same("topicPreviewsPayload", [path, false], topicPreviewsPayload(false)) as Record<string, { text: string }>;
    expect(last.silent!.text).toBe("now it speaks");
    db.close();
  });

  test("an unchanged database is answered from the cache, and requests together share a build", async () => {
    const path = freshDb();
    const { db } = seed(path, 30);
    let builds = 0;
    const count = { machineRowSql: () => { builds++; return MACHINE_ROW_SQL; } };
    const first = await rust("topicPreviewsPayload", [path, false], count);
    const cost = builds;
    expect(cost).toBeGreaterThan(0);
    expect(await rust("topicPreviewsPayload", [path, false], count)).toEqual(first);
    expect(builds).toBe(cost);
    expect(await rust("topicPreviewsTogether", [path], count)).toEqual([first, first, first]);
    expect(builds).toBe(cost * 2);
    db.close();
  });

  test("a database that is not there is an error, not a panic", async () => {
    await expect(rust("topicPreviewsPayload", [join(root, "none.db"), false])).rejects.toThrow();
  });
});

describe("the zone of a visual delivery", () => {
  const box = (block: string) => `text\n\`\`\`zone\n${block}\n\`\`\`\n`;

  test("the rectangles and the pair", async () => {
    for (const thread of [
      [], ["none"], [box("1,2,3,4")], [box("1,2,3,4"), box(" 5 , 6 ,7,8 \n.selector\n9,9,9,9")], [box("1,2,3,4"), box(".only a selector")], [box("1,2,3\n-1,2,3,4\n1.5,2,3,4")], [`${box("1,1,1,1")}${box("2,2,2,2")}`],
      ["```zone 1,2,3,4```"], ["```zone \r\n1,2,3,4\r\n```"], [box("99999999999999999999,1,1,1")],
    ]) await same("parseZone", [thread], parseZone(thread));
    for (const paths of [
      [], ["/a/before.png"], ["/a/before.png", "/a/after.png"], ["/a/prima.PNG", "/a/dopo.png", "/a/After-2.png"], ["/before/x.png", "/after/y.png"], ["/a/before.jpg", "/a/after.png"], ["/a/before-after.png"],
    ]) await same("pickBeforeAfter", [paths], pickBeforeAfter(paths));
  });

  const grey = png(12, 8, (x, y) => [x * 21, y * 30, 200]);
  const changed = png(12, 8, (x, y) => (x > 3 && x < 7 && y > 1 && y < 5 ? [255, 255, 255] : [x * 21, y * 30 + (x === 0 ? 24 : x === 11 ? 25 : 0), 200]));

  test("pixel by pixel, the map included", async () => {
    const rects = [[4, 2, 3, 3], [0, 0, 12, 8], [10, 6, 50, 50], [5, 5, 0, 0], [3, 0, 4, 0], [40, 40, 2, 2]];
    const packed = (r: typeof grey) => [r.width, r.height, hex(r.data)];
    for (const set of [[], ...rects.map((r) => [r]), rects]) {
      for (const [before, after] of [[grey, changed], [grey, grey], [grey, png(3, 3, () => [0, 0, 0])]] as const) {
        for (const threshold of [ZONE_OUTSIDE_THRESHOLD, 0.5]) {
          const bun = compareOutsideZone(before, after, set.map(([x, y, w, h]) => ({ x: x!, y: y!, w: w!, h: h! })), threshold);
          await same("compareOutsideZone", [packed(before), packed(after), set, threshold], { ...bun, map: bun.map && hex(bun.map.data) });
        }
      }
    }
  });

  test("the whole check over a thread", async () => {
    const dir = join(root, "zone");
    mkdirSync(dir);
    for (const [name, picture] of [["before", grey], ["after", changed], ["after-small", png(3, 3, () => [0, 0, 0])]] as const) writeFileSync(join(dir, `${name}.png`), encodePng(picture));
    writeFileSync(join(dir, "after-broken.png"), "not a png");
    const f = (name: string) => join(dir, `${name}.png`);
    const threads: Array<Array<[string, string | null, string?]>> = [
      [[box("4,2,3,3"), null]], [["no zone", JSON.stringify([f("before"), f("after")])]], [[box("4,2,3,3"), JSON.stringify([f("before"), f("after")])]], [[box("0,0,12,8"), JSON.stringify([f("before"), f("after"), 4])]],
      [[box("4,2,3,3"), JSON.stringify([f("before"), f("after-small")])]], [[box("4,2,3,3"), JSON.stringify([f("before"), f("after-broken")])]], [[box("4,2,3,3"), JSON.stringify([f("before"), f("after-missing")])]],
      [[box("4,2,3,3"), "broken"]], [[box("4,2,3,3"), JSON.stringify([f("before"), f("after")]), "status"]], [["x", JSON.stringify([f("before")])], [box("1,1,1,1"), JSON.stringify([f("after")]), "delivery"]],
    ];
    for (const thread of threads) {
      const path = freshDb();
      const db = new Database(path);
      db.run("PRAGMA foreign_keys = OFF");
      thread.forEach(([content, media, kind], i) => db.run("INSERT INTO task_comments (id, task_id, author, content, media, kind, created_at) VALUES (?, 'card', 'user', ?, ?, ?, ?)", [`c${i}`, content, media, kind ?? "comment", `2026-12-1${i}`]));
      const rows = readThreadMedia(db, "card");
      await same("readThreadMedia", [path, "card"], rows);
      const bun = runZoneCheck(rows);
      const map = bun.status === "red" && bun.mapPath ? decodePng(readFileSync(bun.mapPath)) : null;
      if (bun.status === "red" && bun.mapPath) rmSync(bun.mapPath);
      await same("runZoneCheck", [path, "card"], bun);
      if (bun.status === "red" && bun.mapPath) expect(decodePng(readFileSync(bun.mapPath))).toEqual(map!);
      db.close();
    }
  });
});

describe("the visual proof", () => {
  const GIT_ENV = { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
  const put = (cwd: string, file: string, text: string) => { mkdirSync(join(cwd, file, ".."), { recursive: true }); writeFileSync(join(cwd, file), text); };

  /** A branch with work of its own, and main merged into it with another card's change. */
  function repo(config: unknown, own: Record<string, string>): string {
    const cwd = join(root, `repo-${copies++}`);
    mkdirSync(cwd);
    git(cwd, "init", "-q", "-b", "main");
    git(cwd, "config", "user.name", "Test");
    git(cwd, "config", "user.email", "test@example.test");
    put(cwd, "README.md", "x");
    if (config !== undefined) put(cwd, "spec-flow.completeness.json", typeof config === "string" ? config : JSON.stringify(config));
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "base");
    git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(cwd, "checkout", "-q", "-b", "topics/coral-card");
    for (const [file, text] of Object.entries(own)) put(cwd, file, text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "own work");
    git(cwd, "checkout", "-q", "main");
    put(cwd, "openspec/changes/other-card/proposal.md", "# other");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "other card");
    git(cwd, "checkout", "-q", "topics/coral-card");
    git(cwd, "merge", "-q", "--no-edit", "main");
    return cwd;
  }

  const CONFIG = { designSystem: { uiRoots: ["client/src/"], exclude: [".test.", "/demo/"] } };
  const UI = { "client/src/A.tsx": "a", "client/src/B.tsx": "b", "client/src/A.test.tsx": "t", "client/srcx/C.tsx": "c", "server/x.ts": "x" };

  test("names, folder, base, precheck", async () => {
    const cwd = repo(CONFIG, { ...UI, "client/src/è.tsx": "accent" });
    for (const [dir, base, tip] of [[cwd, "origin/main"], [cwd, "origin/main", "HEAD~1"], [cwd, "nowhere"], [join(root, "no-folder"), "origin/main"], [cwd, "HEAD"]] as const) {
      await same("gitDiffNames", [dir, base, tip ?? null], gitDiffNames(dir, base, tip));
    }
    for (const base of [null, "", "dev"]) await same("proofBaseRef", [base], proofBaseRef(base));
    for (const touched of [
      [], ["client/src/A.tsx"], ["openspec/changes/mine/tasks.md"], ["openspec/changes/other/visual-proof.json", "openspec/changes/other/visual-proof/F-375.jpg", "openspec/changes/mine/tasks.md"],
      ["openspec/changes/other/shot.PNG"], ["openspec/changes/_visual-proof-auto/x/notes.md"], ["openspec/changes/loose.md"], ["x/openspec/changes/a/b.md"],
    ]) await same("proofDirFor", [touched, "slug"], proofDirFor(touched, "slug"));
    for (const config of [CONFIG, undefined, "broken", "null", {}, { designSystem: [] }, { designSystem: { uiRoots: ["client/src"], uiExtensions: [".ts"] } }, { designSystem: { uiRoots: ["client/src"], exclude: ["(?<!B)\\.tsx$"] } }]) {
      const dir = repo(config, UI);
      await same("hasTouchedUiFiles", [dir, "origin/main"], hasTouchedUiFiles({ diffNames: gitDiffNames }, { cwd: dir, baseRef: "origin/main" }));
    }
    const bad = repo({ designSystem: { uiRoots: ["client/src"], exclude: ["("] } }, UI);
    expect(() => hasTouchedUiFiles({ diffNames: gitDiffNames }, { cwd: bad, baseRef: "origin/main" })).toThrow();
    await expect(rust("hasTouchedUiFiles", [bad, "origin/main"])).rejects.toThrow();
  });

  test("an answer of git over the megabyte counts as no answer", async () => {
    const own: Record<string, string> = {};
    for (let i = 0; i < 4600; i++) own[`client/src/${"d".repeat(220)}-${i}.tsx`] = "";
    const cwd = repo(CONFIG, own);
    expect(gitDiffNames(cwd, "origin/main")).toEqual([]);
    await same("gitDiffNames", [cwd, "origin/main", null], []);
  }, 60_000);

  /** Everything a round leaves behind: answer, files, commits, words of the log. */
  function outcome(cwd: string, result: unknown, shots: unknown[], logs: unknown[]) {
    const files = git(cwd, "ls-files", "openspec").split("\n").filter((f) => f && existsSync(join(cwd, f))).map((f) => [f, readFileSync(join(cwd, f), "utf8")]);
    return { result: wire(result), files, dirt: git(cwd, "status", "--short"), history: git(cwd, "log", "-3", "--format=%an %s", "--name-only"), shots, logs };
  }

  /** `steps` run on both twins of the same repository; `failAt` breaks the camera at that width. */
  async function rounds(config: unknown, own: Record<string, string>, steps: Array<{ request?: object; failAt?: number; before?: (cwd: string) => void }>) {
    const made = repo(config, own);
    const twins = ["bun", "rust"].map((name) => { const cwd = join(root, `${name}-${copies++}`); cpSync(made, cwd, { recursive: true }); return cwd; });
    for (const [index, step] of steps.entries()) {
      const seen = [];
      for (const [side, cwd] of twins.entries()) {
        step.before?.(cwd);
        const shots: unknown[] = [];
        const logs: unknown[] = [];
        const screenshot: VisualProofDeps["screenshot"] = async (url, out, opts) => {
          shots.push([url, out.slice(cwd.length), opts]);
          if (opts.width === step.failAt) return false;
          writeFileSync(out, `round ${index} at ${opts.width}`);
          return true;
        };
        const request = { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "topics/coral card!", ...step.request };
        const settle = (p: Promise<unknown>) => p.catch(() => "threw");
        const result = side === 0
          ? await settle(writeVisualProof({ diffNames: gitDiffNames, screenshot, log: (text, error) => logs.push([text.replaceAll(cwd, ""), error !== undefined]) }, request))
          : await settle(rust("writeVisualProof", [request], { screenshot, log: (text: string, error: boolean) => void logs.push([text.replaceAll(cwd, ""), error]) }));
        seen.push(outcome(cwd, result, shots, logs));
      }
      expect(seen[1], `round ${index}`).toEqual(seen[0]!);
    }
    return twins;
  }

  test("first round, unchanged, changed, then before and after", async () => {
    const twins = await rounds(CONFIG, UI, [
      {}, {},
      { before: (cwd) => { put(cwd, "client/src/A.tsx", "a2"); git(cwd, "commit", "-qam", "again"); } },
      { before: (cwd) => { put(cwd, "client/src/D.tsx", "d"); git(cwd, "add", "client"); git(cwd, "commit", "-qm", "one more"); } },
    ]);
    const proof = JSON.parse(readFileSync(join(twins[1]!, "openspec/changes/_visual-proof-auto/topics-coral-card/visual-proof.json"), "utf8")) as Array<{ component: string; reference: string }>;
    expect(proof.map((e) => e.component).sort()).toEqual(["client/src/A.tsx", "client/src/B.tsx", "client/src/D.tsx"]);
    expect(proof[0]!.reference).toBe("before-1440.jpg");
  });

  test("the change the card authored, a page that is not there, a camera that breaks", async () => {
    await rounds(CONFIG, { ...UI, "openspec/changes/mine/tasks.md": "# mine" }, [{ failAt: 1440 }, { request: { url: null } }, { request: { url: null, unavailableReason: "no server" } }, { request: { url: "" } }, {}]);
  });

  test("nothing to prove", async () => {
    await rounds(CONFIG, { "server/x.ts": "x" }, [{}, { request: { url: null } }]);
    await rounds(undefined, UI, [{}]);
    await rounds({ designSystem: { uiRoots: ["client/src"], exclude: ["("] } }, UI, [{}]);
  });

  const at = "openspec/changes/mine/visual-proof.json";
  const written = (text: string, more: Record<string, string> = {}) => ({ ...UI, "openspec/changes/mine/tasks.md": "# mine", [at]: text, ...more });
  test("a proof somebody else wrote: kept, odd or broken", async () => {
    const kept = JSON.stringify([{ b: 1.0, "10": [], "2": {}, component: "client/src/Z.tsx", widths: { "1440": "z.jpg" }, reference: "è\u2028" }, { component: "client/src/A.tsx", widths: { "1440": "old.jpg" } }]);
    await rounds(CONFIG, written(kept, { "openspec/changes/mine/old.jpg": "old" }), [{}]);
    await rounds(CONFIG, written(kept), [{}]);
    await rounds(CONFIG, written("broken"), [{}]);
    await rounds(CONFIG, written('{"not":"a list"}'), [{}]);
    await rounds(CONFIG, written("[null]"), [{}]);
    await rounds(CONFIG, written('["text", 3, {"component": 7}]'), [{}]);
    await rounds(CONFIG, written('[{"component":"client/src/A.tsx","widths":{"1440":5}}]'), [{}]);
    await rounds(CONFIG, written('[{"component":"client/src/A.tsx","widths":null}]'), [{}]);
  });

  test("a folder that cannot be made", async () => {
    await rounds(CONFIG, { ...UI, "openspec/changes/_visual-proof-auto": "a file" }, [{}]);
  });
});
