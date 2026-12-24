/**
 * The records of a delivery served by the Rust crate, behind the same functions
 * Bun has. The calls are synchronous like theirs: two named pipes and a blocking
 * read. What Rust asks back (`src/ports/records.rs`) is answered by the real Bun
 * functions on the same database file.
 */
import type { Database } from "bun:sqlite";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capReviewBounce } from "../../../server/services/tasks/review-bounce";
import { DELIVERY_SNAPSHOT_COLUMNS, TaskServiceError, trackDeliveryNote } from "../../../server/services/tasks/shared-constants";
import { releaseWaitsOnBlocker } from "../../../server/services/tasks/wait-blocker";
import { markTargetNotificationsSeen } from "../../../server/db/notification-log";
import { isAgentWorking, statusEventEnters } from "../../../shared/board";
import { agentAuthorSql, recordedActor } from "../../../shared/comment-author";
import { isAutoCapturedPreview, isDeliverySheetPath } from "../../../shared/media-kind";
import { questionToProse } from "../../../shared/question-prose";

export const RECORDS_DRIVER = process.env.TOPICS_RECORDS_DRIVER ?? join(import.meta.dir, "../target/release/driver_records");

// Bun types nothing here on purpose: the bridge carries JSON.
type Json = any;
export type Answers = Record<string, (args: Json) => unknown>;

let pipes: { write: number; read: number } | null = null;
let rest = "";
const chunk = Buffer.alloc(1 << 20);

function open(): { write: number; read: number } {
  if (pipes) return pipes;
  if (!existsSync(RECORDS_DRIVER)) throw new Error(`no driver at ${RECORDS_DRIVER}: cargo build --release --bin driver_records`);
  const dir = mkdtempSync(join(tmpdir(), "records-pipes-"));
  const [input, output] = [join(dir, "in"), join(dir, "out")];
  if (Bun.spawnSync(["mkfifo", input, output]).exitCode !== 0) throw new Error("mkfifo failed");
  Bun.spawn(["sh", "-c", 'exec "$0" <"$1" >"$2"', RECORDS_DRIVER, input, output], { stdio: ["ignore", "ignore", "inherit"] }).unref();
  pipes = { write: openSync(input, "w"), read: openSync(output, "r") };
  rmSync(dir, { recursive: true });
  send({ agentAuthorSql: agentAuthorSql(), snapshotColumns: DELIVERY_SNAPSHOT_COLUMNS });
  process.on("exit", () => { closeSync(pipes!.write); });
  return pipes;
}

function send(message: Json): void {
  const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
  for (let at = 0; at < bytes.length;) at += writeSync(open().write, bytes, at);
}

const decoder = new TextDecoder();
function receive(): Json {
  for (;;) {
    const end = rest.indexOf("\n");
    if (end >= 0) {
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      // The crate logs to stdout as Bun does; a message of the protocol is an object.
      if (!line.startsWith("{")) { process.stderr.write(`${line}\n`); continue; }
      return JSON.parse(line);
    }
    const n = readSync(open().read, chunk);
    if (n === 0) throw new Error("the driver died");
    rest += decoder.decode(chunk.subarray(0, n), { stream: true });
  }
}

const RULES: Answers = {
  statusEventEnters: ([content, status]) => statusEventEnters(content, status),
  recordedHuman: (by) => recordedActor("human", by),
  isAgentWorking: (state) => isAgentWorking(state),
  isDeliverySheet: (path) => isDeliverySheetPath(path),
  isAutoPreview: (path) => isAutoCapturedPreview(path),
  questionToProse: (content) => questionToProse(content),
};

/** One operation of the driver. */
export function rust(op: string, db: Database | null, args: Json, answers: Answers = {}): Json {
  open();
  if (process.env.TOPICS_RECORDS_CALLS) appendFileSync(process.env.TOPICS_RECORDS_CALLS, `${op}\n`);
  send({ op, db: db?.filename ?? "", args });
  for (;;) {
    const message = receive();
    if ("done" in message) return message.done;
    if ("refused" in message) throw new TaskServiceError(message.refused.code, message.refused.message);
    if ("broken" in message) throw new Error(message.broken);
    const answer = answers[message.call] ?? RULES[message.call];
    if (!answer) throw new Error(`nobody answers ${message.call}, asked by ${op}`);
    let reply: Json;
    try { reply = { reply: answer(message.args) ?? null }; } catch (error) { reply = { failed: String((error as Error).message) }; }
    send(reply);
  }
}

/** What the owner of the board tables does with the changes Rust asks for. */
export function applyWrites(db: Database, writes: Json[], shared: Json): number[] {
  const one = (w: Json): number => {
    const run = (sql: string, ...values: Json[]) => Number(db.prepare(sql).run(...values).changes);
    switch (w.write) {
      case "card":
        return run(
          `UPDATE tasks SET ${w.set.map(([c]: Json) => `${c} = ?`).join(", ")} WHERE id = ?${w.onlyIf.map(([c]: Json) => ` AND ${c} IS ?`).join("")}`,
          ...w.set.map(([, v]: Json) => v), w.id, ...w.onlyIf.map(([, v]: Json) => v),
        );
      case "children": return run("UPDATE tasks SET parent_task_id = ?, updated_at = ? WHERE parent_task_id = ?", w.to, w.at, w.from);
      case "thread": return run("UPDATE task_comments SET task_id = ? WHERE task_id = ?", w.to, w.from);
      case "waiting":
        return run(
          `UPDATE tasks SET blocked_by_task_id = ?, updated_at = ? WHERE blocked_by_task_id = ? AND archived = 0 AND id NOT IN (${w.except.map(() => "?").join(", ")})`,
          w.to, w.at, w.from, ...w.except,
        );
      case "archiveSubtree": shared.archiveSubtree(w.id, w.at); return 1;
      case "commentKind": return run("UPDATE task_comments SET kind = ? WHERE id = ?", w.kind, w.id);
      case "dropNotes": return run("DELETE FROM task_comments WHERE task_id = ? AND kind = 'review-note' AND content LIKE ?", w.taskId, `${w.prefix}%`);
      case "note": return run("INSERT INTO task_comments (id, task_id, author, content, kind, created_at) VALUES (?, ?, ?, ?, 'review-note', ?)", shared.uuid(), w.taskId, w.author, w.content, w.at);
      case "openApproval":
        return run(
          "INSERT INTO approvals (id, task_id, requested_by, approval_type, from_status, to_status, status, created_at) VALUES (?, ?, 'dispatcher', 'review', ?, 'done', 'pending', ?)",
          shared.uuid(), w.taskId, w.fromStatus, w.at,
        );
      case "settleApprovals":
        // Best effort, as `settleReviewApproval`: accounting never fails the transition.
        try { return run(
          "UPDATE approvals SET status = ?, reviewed_by = ?, review_comment = COALESCE(?, review_comment), reviewed_at = ? WHERE task_id = ? AND approval_type = 'review' AND status = 'pending'",
          w.outcome, w.by, w.comment, w.at, w.taskId,
        ); } catch { return 0; }
      case "pathMark":
        return run("INSERT INTO activity_log (id, timestamp, category, level, title, entity_type, entity_id) VALUES (?, ?, 'landing-path', 'info', ?, 'task', ?)", crypto.randomUUID(), w.at, w.event, w.taskId);
      default: throw new Error(`unknown write ${w.write}`);
    }
  };
  return writes.length === 1 ? [one(writes[0])] : db.transaction(() => writes.map(one))();
}

/** The board as Bun answers for it. `svc` is the assembled task service. */
function boardAnswers(db: Database, shared: Json, svc: Json): Answers {
  const task = (id: string) => { const row = shared.getTaskRow(id); return row ? shared.rowToTask(row) : null; };
  return {
    now: () => shared.now(),
    write: (writes) => applyWrites(db, writes, shared),
    card: task,
    cardWithCounts: (id) => shared.withSubtaskCounts([task(id)])[0],
    cardInFull: (id) => svc.get(id)?.task,
    addComment: (comment) => svc.addComment(comment),
    logStatus: (e) => shared.logStatus(e.taskId, e.from, e.to, e.by, e.reason, e.origin ?? undefined),
    askParkedChildren: (taskId) => svc.askParkedChildren({ taskId, by: "dispatcher", evenIfLive: true }),
    hasActiveChildren: (id) => shared.hasActiveChildren(id),
    childLeftFlight: ([parent, by]) => shared.childLeftFlight(parent, by, svc),
    releaseWaits: ([id, at]) => releaseWaitsOnBlocker(db, id, at),
    capReviewBounce: ([id, to, by]) => {
      const row = shared.getTaskRow(id);
      const capped = capReviewBounce(svc, db, row, "review", id, { status: to, description: row.description }, "human", by);
      return { held: capped.status === undefined, description: capped.description };
    },
    agentAsk: (id) => shared.agentAskOnThread(id),
    writeAsk: ([id, ask, fallback]) => shared.writeSystemDeliveryAsk(id, ask, fallback),
    promotePreview: (id) => shared.promoteReviewPreview(id),
    ensureSheet: (id) => shared.ensureDeliverySheet(id),
    duplicatePreview: ([id, path]) => shared.duplicatePreviewOf(id, path)?.path,
    rejectedPreviews: (raw) => shared.rejectedPaths(raw),
    notificationsSeen: (id) => markTargetNotificationsSeen("task", id),
  };
}

export function rustDeliveryMethods(db: Database, _opts: unknown, shared: Json): Json {
  const call = (op: string) => function (this: Json, args: Json = {}) { return rust(op, db, args, boardAnswers(db, shared, this)); };
  const nothing = (op: string) => function (this: Json, args: Json) { rust(op, db, args, boardAnswers(db, shared, this)); };
  return {
    deliverToReviewBySystem: call("deliverToReviewBySystem"),
    retirePreview: call("retirePreview"),
    sweepReviewPreviews: call("sweepReviewPreviews"),
    recordDelivery: nothing("recordDelivery"),
    setDeliveryStat: call("setDeliveryStat"),
    setDeliveryBranch(this: Json, taskId: string, branch: string) { rust("setDeliveryBranch", db, { taskId, branch }, boardAnswers(db, shared, this)); },
    rememberAttemptBranch(this: Json, taskId: string, branch: string) { rust("rememberAttemptBranch", db, { taskId, branch }, boardAnswers(db, shared, this)); },
  };
}

export function rustLandMethods(db: Database, _opts: unknown, shared: Json, listLandingAuditCandidates: () => unknown): Json {
  const names = ["reviewDecision", "merge", "setLandIntent", "settleLanded", "proposeDeploy", "beginDeploy", "finishDeploy"];
  const methods = Object.fromEntries(names.map((op) => [op, function (this: Json, args: Json) { return rust(op, db, args, boardAnswers(db, shared, this)); }]));
  return {
    ...methods,
    recordLandingState(this: Json, args: Json) { rust("recordLandingState", db, args, boardAnswers(db, shared, this)); },
    countUnlanded(this: Json, projectId?: string) { return rust("countUnlanded", db, { projectId }); },
    listLandingAuditCandidates,
  };
}

let tickets = 0;
/** `bun` is the original: it keeps the notes of a test that injects its own probe. */
export function rustDeliveryClaims(db: Database, opts: Json, core: Json, bun: Json): Json {
  const answers: Answers = { now: () => core.now(), write: (writes) => applyWrites(db, writes, core) };
  return {
    ...bun,
    hasFreshAgentComment: (taskId: string) => rust("hasFreshAgentComment", db, { taskId }, answers),
    markReopened: (taskId: string, from: string, to: string, actor: string, by: string) => { rust("markReopened", db, { taskId, from, to, actor, by }, answers); },
    settleReviewApproval: (taskId: string, outcome: string, by: string, ts: string, comment?: string | null) => { rust("settleReviewApproval", db, { taskId, outcome, by, ts, comment }, answers); },
    annotateDeliveryClaims(taskId: string, projectId: string | undefined, emit: (a: Json) => unknown) {
      if (opts.probeFor) return bun.annotateDeliveryClaims(taskId, projectId, emit);
      const ticket = ++tickets;
      const roots: Answers = {
        ...answers,
        addComment: emit,
        rootFor: ([task, project, topic]) => opts.repoRootFor?.({ taskId: task, projectId: project ?? undefined, assignedTopicId: topic }),
        repoRoots: () => opts.listRepoRoots?.(),
        projectDirs: () => opts.listProjectDirs?.(),
        serverRoot: () => join(import.meta.dir, "../../.."),
        lateNote: ([task, project]) => opts.onLateDeliveryNote?.(task, project ?? undefined),
      };
      if (!rust("annotateDeliveryClaims", db, { taskId, projectId, ticket }, roots)) return;
      trackDeliveryNote(new Promise((done) => setTimeout(() => { rust("finishLateNote", db, { ticket }, roots); done(); }, 0)));
    },
  };
}
