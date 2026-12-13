/**
 * The dry replay of the scheduled review on past cards (`scripts/replay-scheduled-review.ts`): the library that
 * decides, and the script's exit codes on a small database of its own.
 *
 * @covers LAND-17
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PERSON_SHARE, replayEligible, replayScheduledReview, type ReplayCard, type ReplayComment, type ReplayInput } from "./scheduled-review-replay";
import { TASKS_DDL } from "../db/test-schema";

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const base = (over: Partial<ReplayCard> = {}): ReplayCard => ({
  id: "card-0001", projectId: "p", text: "Riordina gli script", description: "", humanAsk: "", humanAskClass: null,
  deliveryBranch: "topics/x", deliveryCommit: "abcdef1234", checksState: "pass", checksCommit: "abcdef1234", hasBarRows: true,
  reviewAt: hoursAgo(10), diffLines: 40, ...over,
});
const said = (author: string, content: string, h: number, kind = "comment"): ReplayComment => ({ author, content, kind, createdAt: hoursAgo(h), quiet: false });
const input = (card: Partial<ReplayCard>, comments: ReplayComment[] = []): ReplayInput => ({ card: base(card), comments });
const covers = ["decision", "visual", "technical"];

describe("the replay decides like the pass, with the doors faked", () => {
  test("a clean delivery lands, a card whose words touch money goes to a person, a technical question is answered", async () => {
    const report = await replayScheduledReview([
      input({ id: "clean" }),
      input({ id: "money", text: "Aggiornare il prezzo dell'abbonamento" }),
      input({ id: "ask", humanAsk: "Map o oggetto per la cache?", humanAskClass: "technical" }),
    ], { covers });
    const byId = Object.fromEntries(report.rows.map((r) => [r.id, r.outcome]));
    expect(byId).toEqual({ clean: "landed", money: "person", ask: "answered" });
    expect(report.personShare).toBeCloseTo(1 / 3);
  });

  test("a card a person wrote on within the pass's hour is never closed or merged", async () => {
    const report = await replayScheduledReview([
      input({ id: "spoke" }, [said("user", "Aspetta, non landare.", 9.5)]),
      input({ id: "spoke-nodelivery", deliveryBranch: null, deliveryCommit: null, checksState: null, checksCommit: null }, [said("agent", "Fatto. Prova: `bun run bench:backup` exit 0", 11), said("user", "No, rifai.", 9.5)]),
    ], { covers, passAfterMinutes: 60 });
    expect(report.rows.map((r) => r.outcome)).toEqual(["held", "person"]);
    expect(report.unsafe).toEqual([]);
  });

  test("a person who writes only AFTER the pass hour does not hold the pass, and the card is reported as late", async () => {
    const report = await replayScheduledReview([
      input({ id: "late", deliveryBranch: null, deliveryCommit: null, checksState: null, checksCommit: null }, [said("agent", "Misurato. Prova: `bun run bench:backup` exit 0", 11), said("user", "Chiusa come doppione.", 2)]),
    ], { covers, passAfterMinutes: 60 });
    expect(report.rows[0]!.outcome).toBe("closed");
    expect(report.unsafe).toEqual([]);
    expect(report.late.map((r) => r.id)).toEqual(["late"]);
  });

  test("a delivery too large for one reading is judged in pieces; one too large for four goes back, never to a person", async () => {
    const report = await replayScheduledReview([input({ id: "big", diffLines: 2500 }), input({ id: "huge", diffLines: 9000 })], { covers });
    expect(report.rows.map((r) => [r.id, r.outcome])).toEqual([["big", "landed"], ["huge", "bounced"]]);
  });

  test("with an empty list the pass is the old one: a card with no bar verdict is not looked at", async () => {
    const report = await replayScheduledReview([input({ checksState: null, checksCommit: null, hasBarRows: false })], { covers: [] });
    expect(report.rows).toEqual([]);
    expect(report.skipped).toBe(1);
  });

  test("which cards the pass would look at", () => {
    expect(replayEligible(base())).toBe(true);
    expect(replayEligible(base({ checksState: "fail" }))).toBe(false);
    expect(replayEligible(base({ checksCommit: "0000000" }))).toBe(false);
    expect(replayEligible(base({ checksState: null, checksCommit: null, hasBarRows: false }))).toBe(true);
    expect(replayEligible(base({ checksState: null, checksCommit: null, hasBarRows: true }))).toBe(false);
    expect(replayEligible(base({ deliveryBranch: null, deliveryCommit: null }))).toBe(true);
    expect(replayEligible(base({ deliveryBranch: null }))).toBe(false);
  });
});

describe("the script exits 0, 1 or 2 on a copy of a database", () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-scheduled-review-test-"));
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  let n = 0;

  function makeDb(cards: Array<Partial<ReplayCard> & { comments?: ReplayComment[] }>, withTasks = true): string {
    const path = join(dir, `db-${n++}.db`);
    const db = new Database(path);
    if (withTasks) {
      db.run(TASKS_DDL);
      db.run("CREATE TABLE task_comments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT, content TEXT NOT NULL, mentions TEXT, created_at TEXT, media TEXT, kind TEXT, message_id TEXT, origin TEXT, quiet INTEGER)");
      cards.forEach((c, i) => {
        const card = base({ id: `card-${i}`, ...c });
        db.run("INSERT INTO tasks (id, project_id, text, description, status, review_at, delivery_branch, delivery_commit, checks_state, checks_commit, checks_json, created_at, updated_at) VALUES (?, 'p', ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?, ?)", [
          card.id, card.text, card.description, card.reviewAt, card.deliveryBranch, card.deliveryCommit, card.checksState, card.checksCommit, card.hasBarRows ? JSON.stringify([{ name: "ok", ok: true }]) : null, hoursAgo(20), hoursAgo(10),
        ]);
        (c.comments ?? []).forEach((m, j) => db.run("INSERT INTO task_comments (id, task_id, author, content, created_at, kind, quiet) VALUES (?, ?, ?, ?, ?, ?, 0)", [`${card.id}-${j}`, card.id, m.author, m.content, m.createdAt, m.kind]));
      });
    }
    db.close();
    return path;
  }
  const run = (path: string, ...extra: string[]) => {
    const p = Bun.spawnSync(["bun", "run", "scripts/replay-scheduled-review.ts", path, "--days", "14", "--sample", "40", ...extra], { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: `${p.stdout}` };
  };

  test("exit 0 when few cards go to a person, and the original is left as it was", async () => {
    const clean = Array.from({ length: 9 }, (_, i) => ({ text: `Riordina gli script ${i}` }));
    const path = makeDb([...clean, { text: "Aggiornare il prezzo dell'abbonamento" }]);
    const before = statSync(path);
    const r = run(path);
    expect(r.code).toBe(0);
    expect(r.out).toContain("landed");
    expect(r.out).toContain("handed to a person: 10.0%");
    const after = statSync(path);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
  }, 30_000);

  test(`exit 1 when more than ${MAX_PERSON_SHARE * 100}% of the judged cards would go to a person`, () => {
    const path = makeDb([{ text: "Riordina gli script" }, { text: "Aggiornare il prezzo dell'abbonamento" }, { text: "Scrivere ai clienti" }]);
    const r = run(path);
    expect(r.code).toBe(1);
    expect(r.out).toContain("handed to a person: 66.7%");
  }, 30_000);

  test("exit 2 when the database has no card in review in the window, or no tasks table", () => {
    expect(run(makeDb([])).code).toBe(2);
    expect(run(makeDb([], false)).code).toBe(2);
    expect(run(makeDb([{ reviewAt: new Date(Date.now() - 40 * 86_400_000).toISOString() }])).code).toBe(2);
  }, 30_000);
});
