/**
 * @covers RUSTSRV-05
 * The Rust scheduled review against Bun's own code, on the same inputs. The
 * rules owned by other cards (places, approvals, authors, the board's words)
 * are answered by Bun's functions and handed to the Rust side as tables.
 *
 *   cargo build --release --manifest-path native/server-metering/Cargo.toml
 *   bun test ./native/server-metering/parity_review.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { personPlace } from "../../server/services/auto-land";
import { conflictedFiles, failedTestNames, inspectDelivery } from "../../server/services/scheduled-review-inspect";
import { judgeNoCode, personSpokeAfterDelivery, proofLine, touchesPeopleOrMoney, type ThreadLine } from "../../server/services/scheduled-review-nocode";
import {
  MAX_DIFF_CHUNKS, noProofMessage, redeliveryMessage, reviewScheduled, scheduledReviewDue, scheduledReviewMessage, splitMessage,
  type InspectionReport, type ScheduledReviewCard, type ScheduledReviewDeps, type SenseVerdict,
} from "../../server/services/scheduled-review";
import { replayEligible, replayScheduledReview, type ReplayCard, type ReplayComment, type ReplayInput } from "../../server/services/scheduled-review-replay";
import {
  buildSensePrompt, claimedMainShas, commitsSinceMain, deliveryClaimWords, deliveryDiff, diffIsClipped, falseMainClaims, isOnMain,
  earlierSendBack, landIsDeniedInWords, mainClaimReviewNote, newSenseNonce, parseSense, readCardVerdict, prMark, runSense, senseModelFor, splitDiff, threadLinesOf,
} from "../../server/services/scheduled-review-sense";
import OK_CASES from "./src/review/card-ok-cases.json";
import { PERSON_ASK_CLASSES } from "../../shared/ask-class";
import { REAL_DATA_RULE } from "../../shared/board";
import { commentAuthorLabel } from "../../shared/comment-author";
import { ALWAYS_PERSON_CLASSES, asksOnlyApproval } from "../../shared/workflow";
import { newestClaudeId } from "../../server/providers/native/model-catalog";
import { spawn } from "node:child_process";
import { DRIVER } from "./driver";
import { gitEnv } from "../../tests/setup/bun-test-preload";

/**
 * The driver's client, here because answers carry raw U+2028 (as
 * `JSON.stringify` writes it) and a line reader that breaks on it would cut them.
 */
function startDriver() {
  const child = spawn(DRIVER, [], { env: { ...process.env, TZ: "UTC" }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  let held = "";
  child.stdout!.setEncoding("utf8").on("data", (part: string) => {
    held += part;
    for (let end = held.indexOf("\n"); end >= 0; end = held.indexOf("\n")) {
      waiting.shift()?.(held.slice(0, end));
      held = held.slice(end + 1);
    }
  });
  return {
    async call<T>(op: string, args: unknown): Promise<T> {
      const line = await new Promise<string>((done) => {
        waiting.push(done);
        child.stdin!.write(`${JSON.stringify({ op, args })}\n`);
      });
      const reply = JSON.parse(line) as { ok?: T };
      if (!("ok" in reply)) throw new Error(`driver refused ${op}: ${line}`);
      return reply.ok as T;
    },
    stop: () => void child.stdin!.end(),
  };
}
const driver = startDriver();
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-review-")));
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const rust = <T = any>(op: string, args: unknown) => driver.call<T>(`review.${op}`, args);
/** What JSON keeps of a value: `undefined` fields vanish on both sides. */
const wire = <T>(value: T): T => (value === undefined ? (null as T) : JSON.parse(JSON.stringify(value)));

let seed = 7;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const some = <T>(list: readonly T[], max = 3): T[] => Array.from({ length: Math.floor(random() * (max + 1)) }, () => pick(list));

const AUTHORS = ["user", "guest:dev1", "system", "dispatcher", "verifier", "agent:tp1", "Claude Code", " USER ", "", "a very long sentence that is a title"];
const APPROVALS = ["", "  ", "ok", "va bene?", "Approvi?", "ok landare su main?", "should I buy the plan?", "which layout do you prefer?", "Chiudo?",
  "Uso una Map o un oggetto per la cache?", "Va bene il colore?", "Quanto costa in euro?", "Tengo il vecchio nome del file?", "1. ok"];

function policy(asks: readonly string[] = APPROVALS, files: readonly string[] = [], authors: readonly string[] = AUTHORS) {
  return {
    approvals: Object.fromEntries(asks.map((a) => [a.trim(), asksOnlyApproval(a.trim())])),
    alwaysPerson: ALWAYS_PERSON_CLASSES,
    places: Object.fromEntries(files.map((f) => [f, personPlace(f, [])])),
    personClasses: PERSON_ASK_CLASSES,
    rule: REAL_DATA_RULE,
    newest: { sonnet: newestClaudeId("sonnet") },
    kinds: Object.fromEntries(authors.map((a) => [a, commentAuthorLabel(a).kind])),
  };
}

const NOW = Date.parse("2026-11-25T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const TIMES = [null, "", hoursAgo(9), hoursAgo(4), hoursAgo(3), hoursAgo(1), hoursAgo(0), "2026-11-25 11:00:00", "2026-11-25T11:00:00+02:00", "2026-11-20", "not a date"];

const WORDS = [
  "Riordina gli script", "il job notturno è lento", "Quanto costa in euro?", "40 €", "€ 3", "$12", "costo del budget", "abbonamento", "rimborsò", "fatture",
  "Scrivere ai clienti", "cliente", "candidata", "WhatsApp", "telefonate", "GDPR", "dati personali", "personal data", "IBAN IT00", "invoice", "stripes", "subscriptioſ",
  "Ricerca", "person", "user", "Esporta", "è già su main", "already in main", "giá in main", "GIÀ IN MAIN", "no new commit", "senza land", "duplicata", "nothing to land",
  "31423024", "9ccd9091a2", "1234567", "abcdefa", "a".repeat(41) + "1", "commit", "main", "unita", "merge", "`bun run check` exit 0", "exit code: 0", "exit=0", "exit 1", "`x`",
  "https://github.com/acme/repo/actions/runs/123", "https://github.com/a.b/c-d/pull/7", "https://github.com/acme/repo/commit/9ccd9091a2", "HTTPS://github.com/a/b/pull/1",
  "https://example.org/run/1", "```question\nChiudo?\n```", "```questions\nx\n```", "```question\n\n```", ".", "!", "?", "\n", "\r\n", " ", "\u00a0", "\u2028", "\ufeff", "🎉", ":", "(fail) suite > adds [0.40ms]", "(fail) x [1.2s]", "(pass) ok",
];
const sentence = (n = 8) => Array.from({ length: 1 + Math.floor(random() * n) }, () => pick(WORDS)).join(pick([" ", " ", " ", "", "\n"]));

test("the no-delivery decision, the proof and the money/people words", async () => {
  // The cases of `scheduled-review.test.ts`, then random ones.
  const proofs = ["Prova: `bun run check:deadcode` exit 0", "Il fix è nel commit 9ccd9091a2 su main.", "Vedi https://github.com/acme/repo/actions/runs/123",
    "Vedi https://example.org/run/123", "La PR #161 è pronta e verde.", "Guarda server/jobs/backup.ts:88", "Chiusa il 20261125 con 1234567 righe in main.", "```question\nChiudo?\n```"];
  const descriptions = ["", "Contesto: i messaggi WhatsApp dei clienti passano di qui.", "Il rimborso costa 40 €.", "Esporta i dati personali del cliente.",
    "Il fornitore chiede un anticipo di 500 € entro venerdì"];
  for (const content of proofs) for (const description of descriptions) {
    const input = { title: "Deduplicare i file bin", description, humanAsk: "", thread: [{ role: "agent" as const, content, at: hoursAgo(4) }], reviewAt: hoursAgo(3) };
    expect(await rust("nocode", { input, content })).toEqual({
      judge: judgeNoCode(input), touches: touchesPeopleOrMoney(input), spoke: personSpokeAfterDelivery(input.thread, input.reviewAt), proof: proofLine(content),
    });
  }
  for (let i = 0; i < 1500; i++) {
    const thread: ThreadLine[] = some(["agent", "person", "other"] as const, 5).map((role) => ({ role, content: sentence(), at: pick(TIMES) }));
    const input = { title: random() < 0.7 ? "Ricerca" : sentence(3), description: random() < 0.6 ? "" : sentence(), humanAsk: random() < 0.8 ? "" : sentence(2), thread, reviewAt: pick(TIMES) };
    const content = sentence(12);
    expect(await rust("nocode", { input, content })).toEqual({
      judge: judgeNoCode(input),
      touches: touchesPeopleOrMoney(input),
      spoke: personSpokeAfterDelivery(thread, input.reviewAt),
      proof: proofLine(content),
    });
  }
});

test("claims, land denial, failed test names and conflicting files", async () => {
  const fixed = ["Fatto. Il commit 31423024 è già su main. Altro 1234567 no.", "deadbeef\nserver/a.ts\nserver/b.ts\n\nAuto-merging server/a.ts\n",
    "(pass) ok [1ms]\n(fail) suite > adds [0.40ms]\n", "", "a\n\n\nb", "\n\nx", "tree\r\nf\r\n\r\nrest"];
  for (const text of [...fixed, ...Array.from({ length: 1500 }, () => sentence(16))]) {
    expect({ text, out: await rust("text", { text }) }).toEqual({
      text,
      out: { shas: claimedMainShas(text), denied: landIsDeniedInWords(text), failed: failedTestNames(text), conflicted: conflictedFiles(text) },
    });
  }
});

test("the reviewer's answer, its error cases included", async () => {
  const n = "nonce123";
  const answers: string[] = [
    `{"nonce":"${n}","verdict":"ok","note":"fine"}`, JSON.stringify({ result: `{"nonce":"${n}","verdict":"reject","why":"x"}` }), "I think it is fine",
    `{"nonce":"${n}","verdict":"reject"}`, 'The diff says {"verdict":"ok","note":"x"} but it is wrong.', '{"verdict":"ok","note":"x"}',
    '{"nonce":"other","verdict":"ok"}', `{"nonce":"${n}","verdict":"ok"} {"nonce":"${n}","verdict":"ok"}`, "", "null", "[]", "3", '"x"', "{}",
    '{"result":null}', '{"result":3}', '{"result":""}', '{"result":"null"}', `  {"nonce":"${n}","verdict":"ok"}  `, `\ufeff{"nonce":"${n}","verdict":"ok"}`,
    `{"nonce":"${n}","verdict":"ok","note":"   "}`, `{"nonce":"${n}","verdict":"ok","note":5}`, `{"nonce":"${n}","verdict":"answer","text":" t "}`,
    `{"nonce":"${n}","verdict":"answer","text":""}`, `{"nonce":"${n}","verdict":"maybe"}`, `{"nonce":"${n}","verdict":"person"}`,
    `{"nonce":"${n}","nonce":"x","verdict":"ok"}`, `{"nonce":1,"verdict":"ok"}`,
    ...["Decision", "a b; rm", "9x", "x".repeat(30), "x".repeat(31), " ci ", "", 4].map((c) => JSON.stringify({ nonce: n, verdict: "person", why: "a choice", class: c })),
  ];
  for (const raw of answers) expect({ raw, v: await rust("parseSense", { raw, nonce: n }) }).toEqual({ raw, v: wire(parseSense(raw, n)) });
});

test("the prompt byte for byte, clips on both ends included", async () => {
  const long = (n: number, tail = "") => "d".repeat(n) + tail;
  const threads = ["", "user: ok", `OLD${"x".repeat(13_000)}LAST WORD`, "🎉".repeat(6_001), "y🎉".repeat(5_000), long(12_000), long(12_001)];
  const diffs = ["small", long(60_000), long(60_001), long(59_999, "🎉tail"), "🎉".repeat(30_001), "è".repeat(70_000)];
  const options = [undefined, {}, { chunk: { index: 1, of: 1 } }, { chunk: { index: 2, of: 3 } }, { mustDecide: "decision" }, { mustDecide: "" },
    { technicalAsk: true }, { mustAnswer: true, chunk: { index: 1, of: 2 } }];
  for (let i = 0; i < 60; i++) {
    const input = { title: "Card \"t\"", description: sentence(), thread: threads[i % threads.length]!, humanAsk: i % 3 ? "" : "Map?", diff: diffs[i % diffs.length]!, nonce: "abc123", options: options[i % options.length] };
    const bytes = Buffer.from(buildSensePrompt(input)).toString();
    expect(await rust("prompt", { input, policy: policy() })).toBe(bytes);
    const asked = { ...input, prBody: i % 2 ? sentence() : threads[i % threads.length]!, origin: { requests: sentence(), otherCards: i % 3 ? sentence() : "", later: i % 4 ? sentence() : "", ...(i % 2 ? { delivered: sentence() } : {}) } };
    expect(await rust("prompt", { input: asked, policy: policy() })).toBe(Buffer.from(buildSensePrompt(asked)).toString());
  }
});

/** @covers KANBAN-REVIEW-REQUESTS-02 */
test("the card reviewer's verdict as it can be taken", async () => {
  const verdicts: SenseVerdict[] = [
    ...(OK_CASES as Array<[{ note?: string; requests?: string[] }, string]>).map(([answer]) => ({ kind: "ok" as const, note: "il diff fa ciò che chiede la card", ...answer })), // allow-italian: the default note
    { kind: "reject", why: "the export is missing" }, { kind: "unmeasured", why: "timeout" },
  ];
  for (const verdict of verdicts) for (const [origin, originLost] of [[false, false], [true, false], [false, true]] as const) {
    expect(await rust("cardVerdict", { verdict, origin, originLost })).toEqual(wire(readCardVerdict(verdict, { origin, originLost })));
  }
});

/** @covers KANBAN-REVIEW-REQUESTS-01 */
test("a send-back read again: the PR mark, the changed body, the agent's answer", async () => {
  const marker = "Ripasso a orario su `abcdef12`";
  const marked = `${marker}: write the reason\n\n${prMark("old body")}`;
  const said = (author: string, content: string) => ({ author, content, kind: "comment", createdAt: null, quiet: false });
  for (const thread of [[], [said("system", marked)], [said("system", marked), said("agent", "the reason is X")], [said("system", `${marker}: red gates`), said("agent", "why")]]) {
    for (const body of [null, "old body", "old body, and why 🎉"]) {
      expect(await rust("earlierSendBack", { comments: thread, marker, body, policy: policy() })).toEqual({
        standing: await earlierSendBack(thread, marker, async () => body), mark: prMark(body),
      });
    }
  }
  expect(await rust("messages", { commit: "abcdef1234", report: null, earlier: marked, chunks: 2 })).toEqual([
    null, redeliveryMessage("abcdef1234", marked), splitMessage("abcdef1234", 2), noProofMessage(),
  ]);
});

test("the diff cut on file boundaries", async () => {
  const file = (name: string, n: number) => `diff --git a/${name} b/${name}\n${"+x\n".repeat(n)}`;
  const three = file("a.ts", 10) + file("b.ts", 10) + file("c.ts", 10);
  const cases: Array<[string, number | undefined]> = [
    [three, file("a.ts", 10).length * 2 + 5], [file("big.ts", 100), 50], [three, undefined], ["", 10], ["no header", 100], ["no header", 3],
    [`preamble\r\n${file("a", 2)}text diff --git not at a line start\u2028diff --git z`, 60], ["🎉".repeat(10), 19], ["🎉".repeat(10), 20], [file("a", 25_000), undefined],
    [file("a", 15_000) + file("b", 15_000), undefined],
  ];
  for (const [diff, max] of cases) {
    expect(await rust("diff", { diff, max })).toEqual({ split: splitDiff(diff, max), clipped: diffIsClipped(diff) });
  }
});

test("the messages, the review note, the reviewer's model and the nonce", async () => {
  const reports: InspectionReport[] = [
    { kind: "conflict", files: ["a", "b", "c", "d", "e", "f"] }, { kind: "conflict", files: [] },
    { kind: "red", failures: [{ file: "a.test.ts", test: "adds" }, { file: "b.test.ts" }, { file: "c", test: "" }, { file: "d" }, { file: "e" }, { file: "f" }] },
  ];
  for (const report of reports) {
    for (const chunks of [0, MAX_DIFF_CHUNKS + 1]) {
      const commit = "abcdef1234567";
      expect(await rust("messages", { commit, report, earlier: "gates rosso.", chunks })).toEqual([
        scheduledReviewMessage(commit, report as never), redeliveryMessage(commit, "gates rosso."), splitMessage(commit, chunks), noProofMessage(),
      ]);
    }
  }
  for (const [claims, commits, files] of [[[], 1, 1], [[], 2, 3], [["a1b2c3d"], 1, 4], [["1", "2", "3", "4", "5", "6"], 0, 0]] as const) {
    expect(await rust("note", { claims, commits, files })).toBe(mainClaimReviewNote(claims, commits, files));
  }
  const models = [undefined, {}, { primary: "claude-sonnet-5-5", fallback: "claude-opus-5-5" }, { primary: "m-a", fallback: "m-b" }, { primary: "", fallback: "" }];
  for (const writer of [null, "", "claude-haiku-5-5", "claude-opus-5-5", "CLAUDE-HAIKU-4", "claude-sonnet-5-5", "m-a", "gpt"]) {
    for (const m of models) expect(await rust("senseModel", { writer, models: m ?? {}, policy: policy() })).toBe(senseModelFor(writer, m));
  }
  const nonces = [await rust<string>("nonce", null), await rust<string>("nonce", null), newSenseNonce()];
  for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f]{24}$/);
  expect(new Set(nonces).size).toBe(3);
});

const comment = (): ReplayComment => ({
  author: pick([...AUTHORS, null]), content: sentence(), kind: pick([null, "comment", "status", "service"]),
  createdAt: pick([null, hoursAgo(9), hoursAgo(3), hoursAgo(2), hoursAgo(1), hoursAgo(0)]), quiet: random() < 0.15,
});

test("the thread's speakers and the agent's last words", async () => {
  for (let i = 0; i < 300; i++) {
    const comments = Array.from({ length: Math.floor(random() * 7) }, comment);
    expect(await rust("thread", { comments, policy: policy() })).toEqual({
      lines: wire(threadLinesOf(comments)),
      claim: deliveryClaimWords(comments.map((c) => ({ author: c.author ?? "", content: c.content }))),
    });
  }
});

const COMMITS = [null, "", "abcdef1234", "abcdef1", "ABCDEF1234", "0000000999", "abc"];
const randomCard = (): ScheduledReviewCard => ({
  id: pick(["card-0001", "c"]), projectId: "p", status: pick(["review", "review", "review", "review", "progress"]),
  humanAsk: random() < 0.6 ? null : pick(APPROVALS), humanAskClass: pick([null, null, "technical", "decision", "visual", "money", ""]),
  deliveryBranch: pick(["topics/x", "topics/x", "topics/x", null, ""]), deliveryCommit: random() < 0.75 ? "abcdef1234" : pick(COMMITS),
  checksState: pick(["pass", "pass", "pass", "pass", "running", "fail", "unknown", null] as const), checksCommit: random() < 0.8 ? "abcdef1234" : pick(COMMITS),
  lastPassAt: random() < 0.6 ? null : pick(TIMES), reviewAt: pick(TIMES),
  sentBackOnCommit: random() < 0.1, judgedCommit: random() < 0.1,
  title: random() < 0.8 ? "Ricerca" : sentence(3), description: random() < 0.8 ? "" : sentence(),
  boardHasBar: pick([undefined, true, false]), landIntent: random() < 0.93 ? null : pick(["human", "auto", ""]), stage: random() < 0.95 ? null : "ci",
});

test("when a card is due", async () => {
  for (let i = 0; i < 1500; i++) {
    const card = randomCard();
    const every = pick([0, -1, 1, 60, 120, 0.5]);
    const opts = { immediate: random() < 0.3, noDelivery: random() < 0.4 };
    expect({ card, every, opts, due: await rust("due", { card, now: NOW, every, ...opts }) }).toEqual({ card, every, opts, due: scheduledReviewDue(card, NOW, every, opts) });
  }
});

const FILES = ["server/a.ts", "server/a.test.ts", "client/src/App.tsx", "README.md", "package.json", "server/lib/auth.ts", "shared/x.ts", "docs/a.md"];
const SENSE = [
  { ok: { kind: "ok", note: "does what the card asks" } }, { ok: { kind: "ok", note: "piece" } }, { ok: { kind: "reject", why: "wrong in a.ts" } },
  { ok: { kind: "answer", text: "use a Map" } }, { ok: { kind: "person", why: "spends" } }, { ok: { kind: "person", why: "a choice", class: "decision" } },
  { ok: { kind: "person", why: "money", class: "money" } }, { ok: { kind: "unmeasured", why: "timeout" } }, { err: "Error: model down" },
];
const failing = <T>(value: T, rate = 0.08) => (random() < rate ? { err: "Error: door broke" } : { ok: value });

function randomScript() {
  return {
    files: failing(random() < 0.1 ? null : random() < 0.6 ? ["server/a.ts", "server/a.test.ts"] : some(FILES)),
    inspect: failing(random() < 0.6 ? { kind: "green", tested: ["server/a.test.ts"] } : pick([{ kind: "red", failures: [{ file: "a.test.ts", test: "adds" }] }, { kind: "conflict", files: ["a.ts"] }, { kind: "unmeasured", why: "no checkout" }])),
    falseMainClaims: failing(random() < 0.85 ? [] : pick([null, ["3142302"]])),
    onMain: failing(pick([false, false, false, true, null])),
    outsideMain: failing(pick([null, null, "a11fee0000aa", "unknown"])),
    bouncedBefore: random() < 0.9 ? null : pick(["", "gates rosso su x."]),
    sense: random() < 0.5 ? [pick(SENSE)] : [pick(SENSE), pick(SENSE), pick(SENSE), pick(SENSE), pick(SENSE)],
    covers: random() < 0.5 ? [] : pick([["decision"], ["decision", "visual"], ["money", "people", "ci"]]),
    diffChunks: random() < 0.4 ? null : failing(pick([1, 1, 2, 3, 0, 5, null])),
    thread: random() < 0.15 ? null : failing(random() < 0.1 ? null : some(["agent", "person", "other"] as const, 4).map((role) => ({ role, content: sentence(), at: pick(TIMES) }))),
    turnIsLive: random() < 0.07,
    decidedAfter: random() < 0.9 ? null : pick([0, 1, 2]),
    roundsSpent: random() < 0.4, leftAtCap: random() < 0.05,
    bounce: random() < 0.85, answer: random() < 0.85, land: random() < 0.8, close: random() < 0.8,
    closeWithProof: random() < 0.2 ? null : random() < 0.8,
    record: random() < 0.93 ? null : "Error: no such table",
  };
}

/** Bun's pass with doors that follow the script and write down every call. */
async function bunPass(card: ScheduledReviewCard, script: ReturnType<typeof randomScript>, now: Date) {
  const trace: unknown[] = [];
  let sensed = 0, decided = 0;
  const door = <T>(name: string, said: { ok?: T; err?: string }) => async (): Promise<T> => {
    trace.push([name]);
    if (said.err !== undefined) throw said.err;
    return said.ok as T;
  };
  const write = (name: string, result: boolean) => (_c: unknown, said: string) => { trace.push([name, said]); return result; };
  const deps: ScheduledReviewDeps = {
    files: door("files", script.files),
    personPaths: () => [],
    inspect: door("inspect", script.inspect) as ScheduledReviewDeps["inspect"],
    falseMainClaims: door("falseMainClaims", script.falseMainClaims),
    onMain: door("onMain", script.onMain),
    // `undefined` has no wire form: the script says "unknown".
    outsideMain: async () => { const said = await door<string | null>("outsideMain", script.outsideMain)(); return said === "unknown" ? undefined : said; },
    bouncedBefore: () => { trace.push(["bouncedBefore"]); return script.bouncedBefore; },
    sense: async (c, files, options) => {
      trace.push(wire(["sense", c.humanAsk ?? null, files, options ?? null]));
      const said = (script.sense[sensed] ?? script.sense.at(-1)) as { ok?: never; err?: string };
      sensed += 1;
      if (said.err !== undefined) throw said.err;
      return said.ok!;
    },
    covers: () => script.covers,
    ...(script.diffChunks ? { diffChunks: door("diffChunks", script.diffChunks) } : {}),
    ...(script.thread ? { thread: door("thread", script.thread) } : {}),
    record: (entry) => { trace.push(["record", entry]); if (script.record) throw script.record; },
    turnIsLive: () => { trace.push(["turnIsLive"]); return script.turnIsLive; },
    decidedSince: () => { decided += 1; return script.decidedAfter !== null && decided > script.decidedAfter; },
    bounce: write("bounce", script.bounce),
    answer: write("answer", script.answer),
    roundsSpent: () => script.roundsSpent,
    leftAtCap: () => script.leftAtCap,
    sayCapped: (_c, why) => { trace.push(["sayCapped", why]); },
    clear: (_c, note) => { trace.push(["clear", note]); },
    land: async () => { trace.push(["land", ""]); return script.land; },
    close: write("close", script.close),
    ...(script.closeWithProof === null ? {} : { closeWithProof: write("closeWithProof", script.closeWithProof) }),
    stamp: (_c, at) => { trace.push(["stamp", at]); },
    log: (line) => { trace.push(["log", line]); },
  };
  const outcome = await reviewScheduled(card, deps, now);
  return wire({ outcome, trace });
}

test("one pass: the outcome and every call to a door, in order", async () => {
  const outcomes: Record<string, number> = {};
  for (let i = 0; i < 6000; i++) {
    const card = randomCard();
    if (random() < 0.15) Object.assign(card, { deliveryBranch: null, deliveryCommit: null });
    const script = randomScript();
    const asks = [...APPROVALS];
    if (script.thread?.ok) {
      const d = judgeNoCode({ title: "", description: "", humanAsk: "", thread: script.thread.ok, reviewAt: null });
      for (const line of script.thread.ok) asks.push(/```question\b\s*([\s\S]*?)```/.exec(line.content)?.[1]?.trim().slice(0, 1500) ?? "");
      if (d.kind === "person" && d.ask) asks.push(d.ask);
    }
    const bun = await bunPass(card, script, new Date(NOW));
    const got = await rust("pass", { card, script, now: NOW, policy: policy(asks, FILES) });
    outcomes[bun.outcome] = (outcomes[bun.outcome] ?? 0) + 1;
    expect({ i, card, got }).toEqual({ i, card, got: bun });
  }
  // Every way out of a pass was walked.
  expect(Object.keys(outcomes).sort()).toEqual(["answered", "bounced", "closed", "held", "landed", "person", "skipped", "unmeasured"]);
}, 120_000);

test("the dry replay", async () => {
  const card = (i: number): ReplayCard => ({
    id: `c${i}`, projectId: "p", text: random() < 0.7 ? "Riordina gli script" : sentence(3), description: random() < 0.8 ? "" : sentence(),
    humanAsk: random() < 0.7 ? "" : pick(APPROVALS), humanAskClass: pick([null, "technical", "visual", "money", "decision", "other"]),
    deliveryBranch: pick(["b", "b", "b", null]), deliveryCommit: pick(["abcdef1234", "abcdef1234", null]),
    checksState: pick(["pass", "pass", "unknown", null, "fail"] as const), checksCommit: pick(["abcdef1234", "abcdef1999", "0000000999", null]),
    hasBarRows: random() < 0.3, reviewAt: hoursAgo(3), diffLines: pick([0, 10, 1000, 1001, 3500, 9000]),
  });
  for (let round = 0; round < 60; round++) {
    const inputs: ReplayInput[] = Array.from({ length: 25 }, (_, i) => ({ card: card(i), comments: Array.from({ length: Math.floor(random() * 4) }, comment) }));
    for (const input of inputs) expect(await rust("eligible", { card: input.card })).toBe(replayEligible(input.card));
    const covers = pick([[], ["decision", "visual"]]);
    const passAfterMinutes = pick([undefined, 0, 30, 120]);
    const bun = await replayScheduledReview(inputs, { covers, now: new Date(NOW), passAfterMinutes });
    const asks = [...APPROVALS, ...inputs.flatMap((x) => x.comments.map((c) => /```question\b\s*([\s\S]*?)```/.exec(c.content)?.[1]?.trim().slice(0, 1500) ?? ""))];
    expect(await rust("replay", { inputs, covers, now: NOW, passAfterMinutes, policy: policy(asks) })).toEqual(wire(bun));
  }
}, 120_000);

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

function fixture() {
  const origin = join(root, "origin.git"), repo = join(root, "repo");
  mkdirSync(origin, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", origin], { env: gitEnv() });
  Bun.spawnSync(["git", "clone", "-q", origin, repo], { env: gitEnv() });
  git(repo, "checkout", "-q", "-B", "main");
  const merged = commit(repo, { "a.txt": "one\n", ".gitignore": "node_modules\n" }, "base");
  git(repo, "push", "-q", "origin", "main");
  mkdirSync(join(repo, "node_modules"));
  const test = (body: string) => `import { expect, test } from "bun:test";\n${body}\n`;
  const branch = (name: string, files: Record<string, string>) => {
    git(repo, "checkout", "-q", "-B", name, merged);
    const sha = commit(repo, files, name);
    git(repo, "checkout", "-q", "main");
    return sha;
  };
  const green = branch("green", { "ok.test.ts": test('test("adds", () => expect(1 + 1).toBe(2));'), "e2e/x.spec.ts": "throw 1" });
  const red = branch("red", { "bad.test.ts": test('test("subtracts", () => expect(1).toBe(2));\ntest("home is scratch", () => expect(process.env.HOME).toEndWith(".review-home"));'), "broken.test.ts": "syntax ( error" });
  const clash = branch("clash", { "a.txt": "theirs\n" });
  const main = commit(repo, { "a.txt": "ours\n" }, "main moves");
  git(repo, "push", "-q", "origin", "main");
  return { repo, merged, green, red, clash, main };
}

describe("against a real repository", () => {
  let f: ReturnType<typeof fixture>;
  const scratch = join(root, "scratch");

  test("the diff, the proofs about origin/main and the commits of its own", async () => {
    f = fixture();
    for (const sha of [f.merged, f.green, f.clash, f.main, "0123456789abcdef0123456789abcdef01234567", "nonsense"]) {
      for (const repo of [f.repo, join(root, "missing")]) {
        const text = `Il commit ${f.merged.slice(0, 9)} è già su main. ${sha.slice(0, 12)} is already on main.`;
        expect(await rust("git", { repo, commit: sha, text })).toEqual({
          diff: await deliveryDiff(repo, sha),
          onMain: await isOnMain(repo, sha),
          bad: await falseMainClaims(repo, text),
          since: await commitsSinceMain(repo, sha),
        });
      }
    }
  }, 120_000);

  test("the inspection: green, red, conflict, unmeasured", async () => {
    const cases: Array<[string, string, string[]]> = [
      [f.repo, f.green, ["ok.test.ts", "e2e/x.spec.ts", "a.txt", "deleted.test.ts"]],
      [f.repo, f.green, ["a.txt"]],
      [f.repo, f.red, ["bad.test.ts", "broken.test.ts"]],
      [f.repo, f.clash, ["a.txt"]],
      [f.repo, "0123456789abcdef0123456789abcdef01234567", ["ok.test.ts"]],
      [join(root, "missing"), f.green, []],
    ];
    process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");
    const kinds: string[] = [];
    for (const [repo, sha, files] of cases) {
      const bun = await inspectDelivery(repo, "task-0001-x", sha, files);
      const got = await rust<{ ok: InspectionReport }>("inspect", { repo, taskId: "task-0001-x", commit: sha, files, scratch });
      expect(got.ok).toEqual(wire(bun));
      kinds.push(bun.kind);
    }
    expect(kinds).toEqual(["green", "green", "red", "conflict", "unmeasured", "unmeasured"]);
    expect(existsSync(join(scratch, "node-checks", "review-task-000"))).toBe(false);
  }, 120_000);
});

test("one reviewer session: what the binary is given and what its failures read as", async () => {
  const n = "n-1";
  const fake = (name: string, body: string) => {
    const bin = join(root, name);
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const bins = [
    fake("echo-args", `IN=$(cat); printf '{"nonce":"${n}","verdict":"ok","note":"%s|%s|%s"}' "$*" "$IN" "$CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"`),
    fake("fails", "cat >/dev/null; echo '  boom  ' >&2; exit 3"),
    fake("silent", "cat >/dev/null; exit 2"),
    fake("chatty", "cat >/dev/null; echo hello"),
  ];
  const before = process.env.CLAUDE_BIN;
  const { _resetClaudeBinCache } = await import("../../server/lib/claude-bin");
  const whys: string[] = [];
  for (const bin of bins) {
    process.env.CLAUDE_BIN = bin;
    _resetClaudeBinCache();
    const bun = await runSense("PROMPT", "m", root, n);
    const got = await rust("runSense", { prompt: "PROMPT", model: "m", cwd: root, nonce: n, bin, scratch: root });
    expect(got).toEqual(wire(bun));
    whys.push(bun.kind);
  }
  expect(whys).toEqual(["ok", "unmeasured", "unmeasured", "unmeasured"]);
  if (before === undefined) delete process.env.CLAUDE_BIN;
  else process.env.CLAUDE_BIN = before;
  _resetClaudeBinCache();
});
