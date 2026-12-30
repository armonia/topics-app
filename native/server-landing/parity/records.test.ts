/**
 * The records of a delivery: Rust held to what Bun did.
 *
 *  1. calls taped while the tests Bun had for these files ran with Rust in
 *     their place, and passed: the board, what the board's owner answered and
 *     wrote, what Rust answered and wrote (`records-tape.ts`);
 *  2. the same for seeded operations on seeded boards, each one equal to Bun's
 *     on a copy of the board when it was recorded. A sample: one call for each
 *     operation, kind of answer and set of questions Rust asked;
 *  3. what only runs at boot, and the pure texts.
 *
 * Everything is in `records.cases.json`, taken from the Bun server before it
 * left the repository. Path report: 3 calls of each question (Bun ran 60 boards).
 *
 *   cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_records
 *   cargo build --release --manifest-path native/server-db/Cargo.toml --bin driver_db
 *   bun test ./native/server-landing/parity/records.test.ts
 *
 * @covers RUSTSRV-01
 */
import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archivedSentence, mergedIntoNote, mergedIntoOf } from "../../../shared/card-merge-note";
import { migratedDatabase } from "../../chat-schema";
import { recordedCases } from "../../recorded";
import { questionToProse } from "../../../shared/question-prose";
import { rust } from "./records-bridge";
import { replay, type Pooled } from "./records-tape";

type Json = any;
const root = mkdtempSync(join(tmpdir(), "records-parity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ROOT = join(import.meta.dir, "../../..");
const cases = recordedCases(import.meta.path, { root, repo: ROOT });
const recorded = (): Json => JSON.parse(readFileSync(process.env.TAPE_SELECTED!, "utf8"));
const pooled: Pooled = { schemas: cases.take("schemas"), pool: cases.take("rows") };
/** The taped calls under one name, asked again of Rust in their order. */
const play = (name: string) => {
  const calls = cases.take<Json[]>(`calls: ${name}`);
  return calls.map((c, i) => ({ c, ...replay(c, pooled, root, `${name} #${i} ${c.op}`) }));
};
const digest = (value: unknown) => createHash("sha1").update(JSON.stringify(value) ?? "undefined").digest("hex").slice(0, 10);

// The preview files the taped boards point at.
const media = join(root, "media");
mkdirSync(join(media, "task-previews"), { recursive: true });
mkdirSync(join(media, "task-sheets"), { recursive: true });
["one", "two", "three"].forEach((name, i) => {
  const file = join(media, "task-previews", `${name}.png`);
  writeFileSync(file, i < 2 ? "same picture" : "another");
  utimesSync(file, 1_000_000 + i, 1_000_000 + i);
});

/** Repeatable choices (mulberry32). */
function dice(seed: number) {
  let s = seed;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, chance: (p: number) => next() < p };
}

/** The suites of Bun that were taped. A call already taped by an earlier one is not repeated. */
const SUITES = [
  "tasks.delivery",
  "tasks.system-delivery",
  "tasks.same-tip-redelivery",
  "tasks.landing",
  "task-merge",
  "tasks.review-bounce-cap",
  "tasks.review-ask",
  "tasks.parked-stall",
  "tasks.workflow",
  "tasks.wait-names-blocker",
  "tasks.waited-out-sweep",
  "tasks.delivery-probe",
  "tasks.delivery-claims",
  "tasks",
  "landing-path",
  "pending-delivery-store",
  "delivery-sheet",
  "delivery-diffstat",
];


describe("the calls of Bun's own tests", () => {
  let taped = 0;
  for (const suite of SUITES) {
    test(suite, () => {
      taped += play(suite).length;
    }, 60_000);
  }
  test("they were taped", () => expect(taped).toBeGreaterThan(70));
});

test("the same operations on seeded boards, errors included", () => {
  const ops = new Set(play("operations").map((p) => p.c.op));
  expect([...ops].sort()).toEqual([
    "beginDeploy", "countUnlanded", "deliverToReviewBySystem", "finishDeploy", "merge", "proposeDeploy", "recordDelivery", "recordLandingState",
    "rememberAttemptBranch", "retirePreview", "reviewDecision", "setDeliveryBranch", "setDeliveryStat", "setLandIntent", "settleLanded", "sweepReviewPreviews",
  ]);
}, 120_000);

const REFUSALS: Array<[string, string]> = [
  ["a card not in review is not decided", "invalid_transition"],
  ["a parent with open steps is not approved", "open_subtasks"],
  ["another board's card is not found", "not_found"],
  ["a card does not merge with itself", "invalid_input"],
  ["an archived card does not merge", "invalid_transition"],
  ["cards of two boards do not merge", "invalid_transition"],
  ["a card with a live agent does not merge", "invalid_transition"],
  ["a card does not merge into its own subtask", "invalid_transition"],
];

describe("what stops a decision in Bun stops it in Rust", () => {
  for (const [name, code] of REFUSALS) {
    test(name, () => {
      const [{ end, c }] = play(`refusal ${name}`) as [ReturnType<typeof play>[number]];
      expect(end.refused.code).toBe(code);
      expect({ turns: c.turns.flatMap((t: Json) => Object.keys(t.effect)), wrote: c.wrote }).toEqual({ turns: [], wrote: {} });
    });
  }
});

test("the backfill writes what Bun writes", () => {
  expect(play("backfill").length).toBeGreaterThan(0);
}, 60_000);

test("path report, stalled cards and approvals read the same", () => {
  const played = play("path report");
  expect(played.filter((p) => p.c.op === "findStalledCards").reduce((n, p) => n + p.end.done.length, 0)).toBeGreaterThan(0);
}, 60_000);

const WORDS = ["fix", "è", "«ok»", "<b>&'\"", "😀😀", "supercalifragilistic", "\u00a0", "\ufeff", "\n\n", "\u0085", "```zone\nx\n```", "```question\nWhich one?\n- yes\n- no\n```", "{title}", "$&", "a"];

test("sheets, feedback and merge notes are the same text", () => {
  const { pick, next } = dice(42);
  const phrase = (n: number) => Array.from({ length: Math.floor(next() * n) }, () => pick(WORDS)).join(pick([" ", " ", ""]));
  for (let i = 0; i < 1_500; i++) {
    const text = phrase(40);
    const [perLine, maxLines] = [pick([1, 2, 5, 34, 62]), pick([0, 1, 3])];
    // A cut through a surrogate pair leaves half of it in Bun; on disk and in the database that half is U+FFFD, what Rust holds.
    expect(digest(rust("wrapText", null, { text, perLine, maxLines }))).toBe(cases.take("wrapText"));
    const sheet: Json = {
      taskId: phrase(4) + "0a1b2c3d4e", title: phrase(12), branch: pick([null, "", "topics/a"]), commit: pick([null, "", "aaaaaaa1"]), filesChanged: pick([null, 0, 3]), uncommittedFiles: pick([null, 0, 2]),
      subtasksDone: 1, subtasksTotal: pick([0, 4]), labels: [phrase(3), "", phrase(4), "third", "fourth"], summary: pick([null, "", phrase(30)]),
    };
    expect(digest(rust("renderDeliverySheet", null, sheet, { questionToProse: (content) => questionToProse(content as string) }))).toBe(cases.take("renderDeliverySheet"));
    const thread = Array.from({ length: 9 }, (_, c) => ({ id: `${pick(["é", ""])}${c}-ab-cd-ef${c}`, author: pick(["user", " USER ", "guest:1", "agent:x", "İuser"]), content: phrase(6), kind: pick([undefined, "comment", "delivery"]), createdAt: String(pick([1, 2, 3, 4, 5])) }));
    const items: Json[] = rust("pickFeedback", null, { thread });
    expect(digest(items)).toBe(cases.take("pickFeedback"));
    const summary = items.map((f) => `[${f.tag.toUpperCase()}]${pick(["", " ", "\u00a0"])}${pick(["yes", "SÌ:", "si", "no", "nope", "sì,", "yes😀", "ſi", "maybe"])}`).join("\n");
    expect(digest(rust("unansweredFeedback", null, { items, summary }))).toBe(cases.take("unansweredFeedback"));
    expect(digest(rust("formatFeedbackList", null, { items }))).toBe(cases.take("formatFeedbackList"));
    const title = phrase(5);
    const note: string = rust("mergedIntoNote", null, { id: "0a1b2c3d", title });
    expect(digest(note)).toBe(cases.take("mergedIntoNote"));
    expect(digest(rust("mergedIntoNote", null, { id: "0a1b2c3d", title: phrase(0) }))).toBe(cases.take("mergedIntoNote empty"));
    const comments = [{ kind: "review-note", content: note }, { kind: pick(["comment", "review-note"]), content: pick([undefined, `${note}\n`, note.replace("0a", "zz")]) }];
    expect(digest(rust("mergedIntoOf", null, { comments }))).toBe(cases.take("mergedIntoOf"));
    expect(digest(rust("archivedSentence", null, { comments }))).toBe(cases.take("archivedSentence"));
  }
});

test("a pending delivery is stored byte for byte as Bun stores it", () => {
  const db = migratedDatabase(join(root, "pending-rust.db"));
  const stored = () => db.query("SELECT task_id, pathname, body_json, commit_sha, rounds FROM pending_deliveries").all();
  const body = { summary: "è 😀 \u2028 \"x\"", n: 1.5, big: 1e21, 10: "ten", nested: { b: [null, true], a: -0 } };
  for (const commit of [null, "aaa", null, "bbb", "bbb"]) {
    rust("savePending", db, { taskId: "c", pathname: "/p", body, commit });
    expect(rust("bumpPending", db, { taskId: "c" })).toBe(cases.take("pending round"));
    expect(stored()).toEqual(cases.take("pending rows"));
  }
  db.run("INSERT INTO pending_deliveries VALUES ('broken', '/p', '[1]', NULL, 'x', 0)");
  expect(rust("loadPending", db, {})).toEqual(cases.take("pending loaded"));
  expect(db.query("SELECT COUNT(*) AS n FROM pending_deliveries").get()).toEqual({ n: 1 });
  db.close();
});

// Git answers after the update returns: the note of a delivery that was replaced meanwhile must be dropped.
test("a late note of an earlier delivery is never written", async () => {
  const db = migratedDatabase(join(root, "late.db"));
  db.run("PRAGMA foreign_keys = OFF");
  const id = "0123456789abcdef";
  db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, 'pA', 'Late note', 'review', 'x', 'x')", [id]);
  const written: string[] = [];
  const answers: Parameters<typeof rust>[3] = {
    now: () => new Date().toISOString(),
    addComment: (a: Json) => { written.push(a.content); },
    rootFor: () => null, repoRoots: () => null, projectDirs: () => null, serverRoot: () => ROOT, lateNote: () => null,
    // The one write of a note: the earlier note of the slot goes.
    write: (writes: Json) => (writes as Json[]).map((w) => (w.write === "dropNotes" ? Number(db.run("DELETE FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content LIKE ?", [w.taskId, `${w.prefix}%`]).changes) : 0)),
  };
  const late: Array<Promise<void>> = [];
  let ticket = 0;
  const annotate = () => {
    const mine = ++ticket;
    if (!rust("annotateDeliveryClaims", db, { taskId: id, ticket: mine }, answers)) return;
    late.push(new Promise((done) => setTimeout(() => { rust("finishLateNote", db, { ticket: mine }, answers); done(); }, 0)));
  };
  const said = (content: string) => db.run("INSERT OR REPLACE INTO task_comments (id, task_id, author, content, kind, created_at) VALUES ('c', ?, 'agent:t1', ?, 'delivery', '2026-12-10T10:00:00.000Z')", [id, content]);
  said("Done, commit 0000000deadbee1.");
  annotate();
  await Promise.all(late);
  expect({ notes: written.length, names: written[0]?.includes("0000000deadbee1") }).toEqual({ notes: 1, names: true });
  written.length = 0;
  annotate();
  said("I rewrote the sentence, no claim left.");
  annotate();
  await Promise.all(late);
  expect(written).toEqual([]);
  db.close();
}, 60_000);

describe("the passes at boot", () => {
  const row = (db: Database, id: string) => db.query("SELECT status, landing_state, landing_witnessed FROM tasks WHERE id = ?").get(id);
  /** The comments and frames the pass sent out, in order. */
  const told = (calls: Array<[string, Json]>) => calls.flatMap(([call, args]) => (call === "addComment" ? [[args.taskId, args.content]] : call === "broadcast" ? [[args.type, args.projectId, args.task.id]] : []));

  test("a push of main closes only the cards whose own merge is on it", () => {
    const [on, off, mute] = cases.take<string[]>("boot push cards");
    const [pass] = play("boot push");
    expect(pass!.calls.filter(([call]) => call === "pushMains")).toHaveLength(1);
    expect(row(pass!.db!, on!)).toEqual({ status: "done", landing_state: "landed", landing_witnessed: 1 });
    expect(row(pass!.db!, off!)).toEqual({ status: "review", landing_state: "unlanded", landing_witnessed: 0 });
    expect(row(pass!.db!, mute!)).toEqual({ status: "review", landing_state: "unpushed", landing_witnessed: 0 });
    const said = told(pass!.calls);
    for (const [id] of said.filter((s) => s.length === 2)) expect([on, off]).toContain(id);
    expect(said).toHaveLength(4);
  });

  test("a card with a commit left on its branch stays open and hears which", () => {
    const { rs, cards: [half], said, run } = boot("sweepUnpushedLands", {
      pushMains: () => ({ pushed: [["/w/a", 1]] }),
      judge: ([, cards]) => cards.map(([id]: [string]) => (id === half ? "a11fee0000aa" : null)),
    });
    rs.db.run("UPDATE tasks SET landing_state = 'unpushed' WHERE id = ?", [half!]);
    run();
    expect(row(rs.db, half!)).toMatchObject({ status: "review", landing_state: "unlanded" });
    expect(said.filter((s) => s.length === 2)).toEqual([[half, "La card non si chiude: sul ramo c'è anche il commit a11fee0000, che non è su main. Consegnala di nuovo, oppure approvala come superata."]]);
  });

  test("only cards with a branch, a known checkout and something left to close are asked to GitHub", () => {
    const cards = cases.take<string[]>("boot merged cards");
    const [pass] = play("boot merged");
    const asked = pass!.calls.filter(([call]) => call === "settleMerged");
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked)).toContain(cards[0]!);
    expect(told(pass!.calls)).toEqual([["task:updated", "pA", cards[0]]]);
  });

  test("quiet mode keeps the audit and leaves the repositories alone", () => {
    const passes = play("boot quiet");
    const done = passes.map((p) => p.calls.map(([call]) => call).filter((call) => ["audit", "pruneRefs", "pruneCarry", "finishedBranches"].includes(call)));
    expect(done).toEqual([["audit"], ["audit", "pruneRefs", "pruneCarry", "finishedBranches"], ["audit", "finishedBranches"]]);
  });

  test("the caps read from the environment", () => {
    const number = (raw: string | undefined, fallback: number) => Number(raw ?? fallback);
    for (const env of [undefined, "", "0", "-1", "12", " 7 ", "1.5", "x"]) {
      const days = number(env, 30);
      expect(rust("refRetention", null, { env })).toBe(Number.isFinite(days) && days > 0 ? days : null);
      const cap = Number(env);
      expect(rust("chatPreviewCap", null, { env })).toBe(Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : 2);
    }
  });
});

// LAND-35: a commit replacing one already judged leaves the same line on both boards.
test("a new commit after a verdict is said on the thread by both", () => {
  const [call] = play("new commit");
  const content = call!.db!.query("SELECT content FROM task_comments").values().flat() as string[];
  expect(content.filter((c) => c.startsWith("Nuovo commit consegnato:"))).toHaveLength(1);
});
