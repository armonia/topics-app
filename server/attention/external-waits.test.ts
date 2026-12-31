/**
 * The waits of a chat that live outside its CLI (BGVIS-11): the pure
 * composers, the reader on the real tables, and the registry that rewrites the
 * chat's task map at every transition.
 * @covers BGVIS-11
 */
import { isExternalWaitKind } from "../../shared/attention";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";
import { freshDb, svc, PID } from "../services/tasks-test-db";
import { migratedDb } from "../schedule/command-test-support";
import type { TaskService } from "../services/tasks";
import {
  cardWaitTask, configureExternalWaits, externalWaitsOf, mailWaitTask, prWaitTask, noteExternalWaitFrame, readExternalWaits, rebuildExternalWaits, refreshExternalWaits,
  sameExternalWaits, scheduledJobTask, withExternalWaits, type CardWaitRow,
} from "./external-waits";
import { configureAttentionStore, countingTasks, getAttention, resetAttentionStore, setBackgroundTasks, subjectsWithExternalWaits, turnEnded, turnStarted, processEnded } from "./store";
import { createMailWaits } from "../mail/waits/service";
import { chatBackgroundChanged, configureAttentionWire } from "./wire";

const AT = "2026-07-09T10:00:00.000Z";
const MAIL_WAITS_SQL = readFileSync(join(import.meta.dir, "..", "db", "migrations", "20261128140000-mail-waits.sql"), "utf8");
const NOW = new Date(AT);

const card = (over: Partial<CardWaitRow> = {}): CardWaitRow => ({
  id: "c1", status: "todo", dispatchState: null, waitReason: null, checksState: null, checksLive: false,
  landIntent: null, stage: null, landingState: null, since: AT, ...over,
});

describe("the pure composers", () => {
  it("a card parked on a condition is a card-wait named by its reason", () => {
    expect(cardWaitTask(card({ dispatchState: "waiting", waitReason: "aspetto la CI" }))).toEqual({ kind: "card-wait", label: "aspetto la CI", startedAt: AT });
    expect(cardWaitTask(card({ dispatchState: "waiting", waitReason: "mail-wait:w1" }))?.label).toBe("in attesa di una mail");
  });

  it("a waiting chip with no reason, or on a card not back in todo, is an old chip and no wait", () => {
    expect(cardWaitTask(card({ dispatchState: "waiting" }))).toBeNull();
    expect(cardWaitTask(card({ dispatchState: "waiting", waitReason: "  " }))).toBeNull();
    expect(cardWaitTask(card({ status: "review", dispatchState: "waiting", waitReason: "aspetto la CI" }))).toBeNull();
    expect(cardWaitTask(card({ status: "backlog", dispatchState: "waiting" }))).toBeNull();
  });

  it("the pre-review checks count only when the live registry confirms them, never the row alone", () => {
    expect(cardWaitTask(card({ status: "in_progress", checksState: "running", checksLive: true }))?.label).toBe("check pre-review");
    expect(cardWaitTask(card({ status: "in_progress", checksState: "running", checksLive: false }))).toBeNull();
  });

  it("a land queued in the CI phase waits for the merge until the card is landed", () => {
    expect(cardWaitTask(card({ status: "review", landIntent: "human", stage: "ci", landingState: "unlanded" }))?.label).toBe("merge in coda");
    expect(cardWaitTask(card({ status: "review", landIntent: "human", stage: "ci", landingState: "landed" }))).toBeNull();
    expect(cardWaitTask(card({ status: "review", landIntent: null, stage: "ci" }))).toBeNull();
    expect(cardWaitTask(card({ status: "done", dispatchState: "waiting" }))).toBeNull();
  });

  it("a mail wait is named by the awaited sender", () => {
    expect(mailWaitTask({ id: "w1", fromMatch: "fornitore@example.com", createdAt: AT })).toEqual({ kind: "mail", label: "fornitore@example.com", startedAt: AT });
  });

  it("a kept job is a wait while it has a next run ahead or a run open; a recurring one is flagged", () => {
    const job = { id: "j1", name: "Report del lunedi", enabled: true, awaitingOwner: false, nextRunAt: "2026-07-10T08:00:00.000Z", running: false, scheduleKind: "cron", createdAt: AT };
    expect(scheduledJobTask(job, NOW)).toEqual({ kind: "scheduled", label: "Report del lunedi", startedAt: AT, recurring: true });
    expect(scheduledJobTask({ ...job, scheduleKind: "at" }, NOW)?.recurring).toBeUndefined();
    expect(scheduledJobTask({ ...job, nextRunAt: "2026-07-09T09:00:00.000Z" }, NOW)).toBeNull();
    expect(scheduledJobTask({ ...job, enabled: false }, NOW)).toBeNull();
    expect(scheduledJobTask({ ...job, awaitingOwner: true }, NOW)).toBeNull();
    expect(scheduledJobTask({ ...job, enabled: false, running: true }, NOW)?.kind).toBe("scheduled");
  });

  it("folding replaces only the external waits and keeps a known wait's start", () => {
    const map = { b1: { kind: "bash", label: "sleep", startedAt: AT }, "card-wait:c1": { kind: "card-wait", label: "old", startedAt: "2026-07-01T00:00:00.000Z" }, "mail:w0": { kind: "mail", label: "x", startedAt: AT } };
    const out = withExternalWaits(map, { "card-wait:c1": { kind: "card-wait", label: "new", startedAt: AT } });
    expect(out).toEqual({ b1: map.b1, "card-wait:c1": { kind: "card-wait", label: "new", startedAt: "2026-07-01T00:00:00.000Z" } });
    expect(sameExternalWaits({ a: { kind: "mail", label: "x", startedAt: AT } }, { a: { kind: "mail", label: "x", startedAt: "later" } })).toBe(true);
    expect(sameExternalWaits({ a: { kind: "mail", label: "x", startedAt: AT } }, {})).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Integration: a real card, the real store
// ─────────────────────────────────────────────────────────────────────────────

const TOPIC = "aaaaaaaa-1111-2222-3333-444444444444";
const SK = "topic:aaaaaaaa";
const SUBJECT = `topic:${TOPIC}`;

describe("a card in waiting assigned to a topic", () => {
  let db: Database;
  let s: TaskService;
  let announced: string[];
  const clock = { t: Date.parse(AT) };

  beforeEach(() => {
    clock.t = Date.parse(AT);
    db = freshDb();
    db.run("ALTER TABLE topics ADD COLUMN session_key TEXT");
    db.exec(MAIL_WAITS_SQL);
    db.prepare("INSERT INTO topics (id, session_key) VALUES (?, ?)").run(TOPIC, SK);
    s = svc(db, clock);
    resetAttentionStore();
    configureAttentionStore({ db: () => null, broadcast: () => {}, recordRow: () => null, sendPush: () => {}, graceMs: 60_000 });
    configureAttentionWire({ subjectForSessionKey: (sk) => (sk === SK ? SUBJECT : null) });
    announced = [];
    // The same wiring as `boot/tracker.ts`: the chat's map with the external waits folded in, and the windows told.
    configureExternalWaits({
      read: (now) => readExternalWaits(db, now),
      changed: (sk) => {
        const base = Object.fromEntries(getAttention(SUBJECT).background.map(({ id, ...t }) => [id, t]));
        chatBackgroundChanged(sk, withExternalWaits(base, externalWaitsOf(sk)));
        announced.push(sk);
      },
      persisted: () => (getAttention(SUBJECT).background.some((t) => t.kind === "card-wait") ? [SK] : []),
    });
  });
  afterEach(() => {
    configureExternalWaits(null);
    configureAttentionWire({ subjectForSessionKey: () => null });
    resetAttentionStore();
  });

  function parkedCard(): string {
    const t = s.create({ projectId: PID, text: "aspetta la CI", status: "todo" });
    s.claim({ taskId: t.id, cap: 5, maxAttempts: 2 });
    s.bindTopic({ taskId: t.id, topicId: TOPIC, ownChat: true });
    turnStarted(SUBJECT);
    turnEnded(SUBJECT, { turnId: "m1", outcome: "done", background: {} });
    s.deferForWait({ taskId: t.id, reason: "aspetto che la CI finisca", minutes: 15, by: "claude", source: "machine" });
    return t.id;
  }

  it("shows the card-wait in the chat's attention, outside every clock of the process, and drops it at the resume", () => {
    const id = parkedCard();
    // The park emptied `assigned_topic_id`: the card's own chat (`topic_id`) still names the topic.
    expect((db.query("SELECT assigned_topic_id FROM tasks WHERE id = ?").get(id) as { assigned_topic_id: string | null }).assigned_topic_id).toBeNull();

    expect(refreshExternalWaits(new Date(clock.t))).toEqual([SK]);
    const a = getAttention(SUBJECT);
    expect(a.state).toBe("working");
    expect(a.background).toEqual([{ id: `card-wait:${id}`, kind: "card-wait", label: "aspetto che la ci finisca", startedAt: expect.any(String) }]);
    // The label is the wait key the service writes (`wait_reason`, normalised).
    // No phase clock of the CLI reads it: a turn parked only on it rests.
    expect(countingTasks(SUBJECT)).toBe(0);
    // The CLI's own snapshot and its process's end leave it in place.
    setBackgroundTasks(SUBJECT, withExternalWaits({}, externalWaitsOf(SK)));
    processEnded(SUBJECT, { cause: "reaper" });
    expect(getAttention(SUBJECT).background.map((t) => t.kind)).toEqual(["card-wait"]);
    expect(announced).toEqual([SK]);

    // A reading with nothing new is no news.
    expect(refreshExternalWaits(new Date(clock.t))).toEqual([]);

    // The resume: the dispatcher claims the card again, and the wait ends.
    clock.t += 16 * 60_000;
    s.claim({ taskId: id, cap: 5, maxAttempts: 3 });
    expect(refreshExternalWaits(new Date(clock.t))).toEqual([SK]);
    expect(getAttention(SUBJECT).background).toEqual([]);
    expect(getAttention(SUBJECT).state).not.toBe("working");
  });

  it("is rebuilt from the database at boot, and a saved wait the database no longer has is taken out", () => {
    const id = parkedCard();
    expect(rebuildExternalWaits(new Date(clock.t))).toEqual([SK]);
    expect(getAttention(SUBJECT).background.map((t) => t.id)).toEqual([`card-wait:${id}`]);

    // A restart: the registry is empty again while the saved map still holds the wait, which ended meanwhile.
    configureExternalWaits({
      read: (now) => readExternalWaits(db, now),
      changed: (sk) => chatBackgroundChanged(sk, withExternalWaits(Object.fromEntries(getAttention(SUBJECT).background.map(({ id: k, ...t }) => [k, t])), externalWaitsOf(sk))),
      persisted: () => (getAttention(SUBJECT).background.some((t) => t.kind === "card-wait") ? [SK] : []),
    });
    db.prepare("UPDATE tasks SET dispatch_state = NULL WHERE id = ?").run(id);
    expect(rebuildExternalWaits(new Date(clock.t))).toEqual([SK]);
    expect(getAttention(SUBJECT).background).toEqual([]);
  });

  it("a card in review with the old waiting chip and no reason makes no task", () => {
    const id = parkedCard();
    db.prepare("UPDATE tasks SET status = 'review', wait_reason = NULL WHERE id = ?").run(id);
    expect(readExternalWaits(db, new Date(clock.t)).get(SK)).toBeUndefined();
  });

  it("an idle chat whose only saved wait is a recurring job is rewritten at boot", () => {
    setBackgroundTasks(SUBJECT, { "scheduled:gone": { kind: "scheduled", label: "Report", startedAt: AT, recurring: true } });
    // A recurring job counts for nothing: the chat is idle, and still holds the task.
    expect(getAttention(SUBJECT).state).toBe("idle");
    expect(subjectsWithExternalWaits()).toEqual([SUBJECT]);
    configureExternalWaits({
      read: (now) => readExternalWaits(db, now),
      changed: (sk) => chatBackgroundChanged(sk, withExternalWaits(Object.fromEntries(getAttention(SUBJECT).background.map(({ id: k, ...t }) => [k, t])), externalWaitsOf(sk))),
      persisted: () => subjectsWithExternalWaits().map((subject) => (subject === SUBJECT ? SK : subject)),
    });
    // The job is gone from the database: the boot takes the saved task out.
    expect(rebuildExternalWaits(new Date(clock.t))).toEqual([SK]);
    expect(getAttention(SUBJECT).background).toEqual([]);
  });

  it("a wait withdrawn by request is announced like the others", () => {
    db.prepare("INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('w9', 'chat', ?, 'box', 'a@example.com', ?, '2026-07-20T00:00:00.000Z', ?)").run(SK, AT, AT);
    const changes: string[] = [];
    const waits = createMailWaits({
      db, mailboxes: () => [], now: () => new Date(clock.t), onChanged: (id) => changes.push(id),
      owners: { isOpen: () => true, wakeCard: () => "done", wakeChat: async () => "done" },
    });
    expect(waits.cancel("w9")).toBe(true);
    expect(changes).toEqual(["w9"]);
  });

  it("a card frame that moves no wait field asks for no reading; one that moves it does", async () => {
    let reads = 0;
    configureExternalWaits({ read: () => { reads++; return new Map(); }, changed: () => {} });
    const task = { id: "c9", status: "todo", dispatchState: null, text: "x" };
    noteExternalWaitFrame({ type: "task:usage-live", task });
    await Bun.sleep(260);
    expect(reads).toBe(0);
    noteExternalWaitFrame({ type: "task:updated", task });
    await Bun.sleep(260);
    expect(reads).toBe(1);
    // The same wait fields again (a comment, a title): no news.
    noteExternalWaitFrame({ type: "task:updated", task: { ...task, text: "y" } });
    await Bun.sleep(260);
    expect(reads).toBe(1);
    noteExternalWaitFrame({ type: "task:updated", task: { ...task, dispatchState: "waiting", waitReason: "ci" } });
    noteExternalWaitFrame({ type: "mail-wait:changed" });
    await Bun.sleep(260);
    expect(reads).toBe(2);
  });

  it("reads a mail wait owned by the chat or by its card, and drops it once it is no longer open", () => {
    const id = parkedCard();
    db.prepare("INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('w1', 'chat', ?, 'box', 'a@example.com', ?, '2026-07-20T00:00:00.000Z', ?)").run(SK, AT, AT);
    db.prepare("INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('w2', 'card', ?, 'box', 'b@example.com', ?, '2026-07-20T00:00:00.000Z', ?)").run(id, AT, AT);
    db.prepare("INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('w3', 'chat', ?, 'box', 'c@example.com', ?, '2026-07-01T00:00:00.000Z', ?)").run(SK, AT, AT);
    const read = readExternalWaits(db, new Date(clock.t)).get(SK) ?? {};
    expect(Object.entries(read).filter(([, t]) => t.kind === "mail").map(([k, t]) => [k, t.label]).sort()).toEqual([["mail:w1", "a@example.com"], ["mail:w2", "b@example.com"]]);
    db.prepare("UPDATE mail_waits SET status = 'matched' WHERE id = 'w1'").run();
    expect(Object.keys(readExternalWaits(db, new Date(clock.t)).get(SK) ?? {}).filter((k) => k.startsWith("mail:"))).toEqual(["mail:w2"]);
  });

  it("reads an open pr wait as a pending `pr` task of the chat, and drops it once it is no longer open", () => {
    db.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261221182438-pr-waits.sql"), "utf8"));
    const insert = db.prepare("INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, state, created_at) VALUES (?, ?, 'o/r', ?, 'merged', ?, ?, ?)");
    insert.run("p1", SK, 42, "2026-07-20T00:00:00.000Z", "open", AT);
    insert.run("p2", SK, 43, "2026-07-20T00:00:00.000Z", "matched", AT);
    insert.run("p3", SK, 44, "2026-07-01T00:00:00.000Z", "open", AT);
    expect(prWaitTask({ id: "p1", prNumber: 42, createdAt: AT })).toEqual({ kind: "pr", label: "PR #42", startedAt: AT });
    const read = readExternalWaits(db, new Date(AT)).get(SK) ?? {};
    expect(Object.entries(read).filter(([, t]) => t.kind === "pr")).toEqual([["pr:p1", { kind: "pr", label: "PR #42", startedAt: AT }]]);
    expect(isExternalWaitKind("pr")).toBe(true);
    db.prepare("UPDATE pr_waits SET state = 'cancelled' WHERE id = 'p1'").run();
    expect(Object.keys(readExternalWaits(db, new Date(AT)).get(SK) ?? {}).filter((k) => k.startsWith("pr:"))).toEqual([]);
  });
});

describe("a scheduled job that keeps its chat", () => {
  it("is a wait of the chat its last run used, while it has a next run ahead or a run open", () => {
    const db = migratedDb();
    const keep = JSON.stringify({ kind: "agent", prompt: "report", chatMode: "keep" });
    const insert = db.prepare(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, policy_json, enabled, next_run_at, created_at, updated_at)
      VALUES (?, ?, NULL, ?, ?, '{}', ?, ?, ?, ?)`);
    insert.run("j1", "Report del lunedi", JSON.stringify({ kind: "every", minutes: 60 }), keep, 1, "2026-07-09T11:00:00.000Z", AT, AT);
    insert.run("j2", "Una volta", JSON.stringify({ kind: "at", at: "2026-07-09T12:00:00.000Z" }), keep, 1, "2026-07-09T12:00:00.000Z", AT, AT);
    insert.run("j3", "Chat nuova", JSON.stringify({ kind: "every", minutes: 60 }), JSON.stringify({ kind: "agent", prompt: "x", chatMode: "fresh" }), 1, "2026-07-09T11:00:00.000Z", AT, AT);
    insert.run("j4", "Spento", JSON.stringify({ kind: "every", minutes: 60 }), keep, 0, null, AT, AT);
    const run = db.prepare(`INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, created_at, process_ref) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    run.run("r1", "j1", "k1", AT, "ok", AT, SK);
    run.run("r2", "j2", "k2", AT, "ok", AT, SK);
    run.run("r3", "j3", "k3", AT, "ok", AT, SK);
    run.run("r4", "j4", "k4", AT, "ok", AT, SK);

    const read = readExternalWaits(db, NOW).get(SK) ?? {};
    expect(read).toEqual({
      "scheduled:j1": { kind: "scheduled", label: "Report del lunedi", startedAt: AT, recurring: true },
      "scheduled:j2": { kind: "scheduled", label: "Una volta", startedAt: AT },
    });

    // A run open keeps a switched-off job a wait until it ends.
    run.run("r5", "j4", "k5", AT, "running", "2026-07-09T10:01:00.000Z", SK);
    expect(Object.keys(readExternalWaits(db, NOW).get(SK) ?? {}).sort()).toEqual(["scheduled:j1", "scheduled:j2", "scheduled:j4"]);
    db.prepare("UPDATE scheduled_job_runs SET status = 'ok' WHERE id = 'r5'").run();
    expect(Object.keys(readExternalWaits(db, NOW).get(SK) ?? {}).sort()).toEqual(["scheduled:j1", "scheduled:j2"]);
  });
});
