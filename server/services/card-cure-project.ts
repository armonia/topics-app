/**
 * A FAULT CARD IS BORN ON THE PROJECT THAT CAN CURE IT, ONE PER FAULT.
 *
 * Cards about a broken CI job were opened on whatever board the reporter stood
 * on, one per runner: nobody there had the code or the access, so they closed
 * with a question or with no cure. Here, for a card opened by automation:
 *  - the board is the project whose repo holds the cure (`cure_repo` when the
 *    opener declares it, else what the report itself names);
 *  - the same fault on another runner is one cause, so one card;
 *  - an open card of that cause sitting on another board is moved, unasked.
 *
 * The cause is stored in `fingerprint` as `ci-fault:<board>:<signature>`, with
 * `?` as board when nothing said where the cure lives.
 *
 * The maintainer loop creates its card with no description and sends it right
 * after: a fault whose cure is not named yet is left alone until the
 * description arrives (`settleCureCard`). Each runner that reported is kept in
 * `task_fault_reporters`, so one recovery does not close the card for all.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { projectIdForPath } from "../../shared/board-base";
import {
  automationGateOff, isAutomationCreator, recurrenceWindowDays, reopenRecurring, repeatedRequestNote,
} from "./card-dedupe";
import type { Task } from "./task-shapes";
import type { TaskService } from "./tasks-service-types";

const PREFIX = "ci-fault";
const UNKNOWN_BOARD = "?";
const ORPHAN_JOB = "orphan-job";
/** The maintainer loop keys this fault once per runner (`<prefix>-ci-orfano-<runner>`), these two prefixes only. */
const ORPHAN_KEY = /^(guasto|fault)-maint-ci-orfano-./;
const ORPHAN_KEY_SQL = "%-maint-ci-orfano-%";

/** A machine name ends in a number ("box-2"); `runner <name>` covers the others. */
const RUNNER_NAMES = /\brunner\s+(?:#?[\w-]*\d[\w-]*|[a-z0-9]+(?:-[a-z0-9]+)+)|\b[a-z]+(?:-[a-z0-9]+)*-\d+\b/g;
const RUNNER_OR_CI = /\b(ci|runners?)\b/;
const FAILURE = /orfan|orphan|stuck|appes|blocc|fail|fall|rott|ross|\bred\b|broken|hang|timeout|crash|pien|full|offline/;

export interface CureProject {
  boardId: string;
  path: string;
}

/** A job nobody owns any more, also when worded as "alive here, closed on GitHub". */
function isOrphanedJob(t: string): boolean {
  if (!/\bjobs?\b/.test(t)) return false;
  return /orfan|orphan/.test(t) || (/\b(vivo|alive|worker)\b/.test(t) && /\b(chiuso|closed)\b/.test(t));
}

/**
 * The part of a CI fault that does not depend on which runner hit it, or null
 * when neither the title nor the cause key says it is such a fault (the usual
 * title rules then apply).
 */
export function ciFaultSignature(title: string, fingerprint?: string | null): string | null {
  const t = title.toLowerCase();
  const key = (fingerprint ?? "").trim();
  if (ORPHAN_KEY.test(key)) return ORPHAN_JOB;
  if (!RUNNER_OR_CI.test(t)) return null;
  // A card with a key of its own that talks about orphaned jobs (the work on the cure) is not the fault.
  if (isOrphanedJob(t)) return key ? null : ORPHAN_JOB;
  if (!FAILURE.test(t)) return null;
  if (!/\brunners?\b/.test(t) && t.search(RUNNER_NAMES) < 0) return null;
  const words = t
    .replace(RUNNER_NAMES, " ")
    .replace(/\b(runners?|sul|sulla|su|nel|on|in|the|il|la)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return words ? words.replace(/ +/g, "-").slice(0, 80) : null;
}

function registeredProjects(db: Database): CureProject[] {
  try {
    const rows = db.query("SELECT path FROM projects WHERE archived = 0").all() as Array<{ path: string }>;
    return rows.map((r) => {
      const path = r.path.replace(/\/+$/, "");
      return { path, boardId: projectIdForPath(path) };
    });
  } catch { return []; /* no registry: the card stays where it was opened */ }
}

/** The only board of a list, or null: two answers are no answer. */
function single(projects: CureProject[]): string | null {
  const ids = new Set(projects.map((p) => p.boardId));
  return ids.size === 1 ? [...ids][0]! : null;
}

/** `owner/name`, a repo URL or a bare project folder name → its board. */
export function boardOfRepo(projects: CureProject[], repo: string): string | null {
  const name = repo.trim().replace(/\/+$/, "").replace(/\.git$/, "").split(/[/:]/).pop()?.toLowerCase();
  return name ? single(projects.filter((p) => basename(p.path).toLowerCase() === name)) : null;
}

/** What the report itself says about where the cure is: a project name, else a workflow file only one project has. */
function boardNamedByReport(projects: CureProject[], report: string): string | null {
  const text = report.toLowerCase();
  // Runner names go first: "casa-ci-2" must not read as a project called "casa".
  const prose = text.replace(RUNNER_NAMES, " ");
  const named = projects.filter((p) => {
    const name = basename(p.path).toLowerCase();
    if (name.length < 3) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9-])${escaped}($|[^a-z0-9-])`).test(prose);
  });
  if (named.length > 0) return single(named);
  const workflow = report.match(/\.github\/workflows\/[\w.-]+\.ya?ml/)?.[0];
  return workflow ? single(projects.filter((p) => existsSync(join(p.path, workflow)))) : null;
}

export interface CureRequest {
  /** The board the card would be born on without this rule. */
  projectId: string;
  text: string;
  description?: string | null;
  cureRepo?: string | null;
  createdBy: string;
  fingerprint?: string | null;
  allowDuplicate?: boolean;
}

export type CurePlacement =
  /** `answerId` is the id this reporter already holds for the card. */
  | { kind: "merged"; task: Task; answerId: string; movedFrom?: string }
  /** `pending`: a fault whose cure is not named yet, to settle when the description arrives. */
  | { kind: "place"; projectId: string; fingerprint?: string; pending?: boolean };

type CureSvc = Pick<TaskService, "get" | "addComment" | "moveToProject">;

interface OpenCard {
  id: string;
  project_id: string;
  fingerprint: string;
  text: string;
  description: string | null;
}

const OPEN = "t.archived = 0 AND t.status != 'done' AND t.parent_task_id IS NULL";

function reporterKey(fingerprint: string | null | undefined): string | null {
  const key = (fingerprint ?? "").trim();
  return ORPHAN_KEY.test(key) ? key.slice(0, 200) : null;
}

/** Remembers that this runner reported the card; a runner that fails again is no longer recovered. */
export function recordReporter(db: Database, taskId: string, bornId: string, fingerprint: string | null | undefined): void {
  const key = reporterKey(fingerprint);
  if (!key) return;
  db.prepare(
    "INSERT INTO task_fault_reporters (task_id, born_id, reporter_key) VALUES (?, ?, ?) ON CONFLICT(task_id, reporter_key) DO UPDATE SET recovered = 0",
  ).run(taskId, bornId, key);
}

/** The open card that already says this fault, if any. */
function findHome(db: Database, projects: CureProject[], args: { signature: string; cure: string | null; projectId: string; exclude?: string }): OpenCard | undefined {
  const { signature, cure, projectId, exclude } = args;
  // Cards opened before this rule still carry the per-runner key: they join too.
  const perRunnerKey = signature === ORPHAN_JOB ? ORPHAN_KEY_SQL : null;
  const rows = db.query(
    `SELECT t.id, t.project_id, t.fingerprint, t.text, t.description FROM tasks t WHERE (t.fingerprint LIKE ? OR t.fingerprint LIKE ?) AND ${OPEN} ORDER BY t.created_at ASC`,
  ).all(`${PREFIX}:%:${signature}`, perRunnerKey) as OpenCard[];
  const open = rows.flatMap((row) => {
    if (row.id === exclude) return [];
    if (row.fingerprint.startsWith(`${PREFIX}:`)) {
      return [{ row, theirs: row.fingerprint.slice(PREFIX.length + 1, row.fingerprint.length - signature.length - 1) }];
    }
    // A per-runner card with no description is still waiting for it: nobody knows its repo yet.
    if (!ORPHAN_KEY.test(row.fingerprint) || !row.description?.trim()) return [];
    return [{ row, theirs: boardNamedByReport(projects, `${row.text}\n${row.description}`) ?? UNKNOWN_BOARD }];
  });
  // The same words about two repos are two faults: a card joins only if its cure
  // is this one or unknown. A report that names no cure also joins the only card
  // there is: the opener on the wrong board is exactly the one who cannot name it.
  const twin = open.find(({ row, theirs }) => theirs === UNKNOWN_BOARD || (cure ? theirs === cure : row.project_id === projectId));
  if (twin) return twin.row;
  return !cure && new Set(open.map(({ row }) => row.project_id)).size === 1 ? open[0]!.row : undefined;
}

/** Stamps the cause on a card and takes it to the cure's board, unless an agent holds it there. */
function moveToCure(db: Database, svc: CureSvc, card: { id: string; project_id: string }, cure: string, signature: string): { task: Task; movedFrom?: string } {
  db.prepare("UPDATE tasks SET fingerprint = ? WHERE id = ?").run(`${PREFIX}:${cure}:${signature}`, card.id);
  if (card.project_id !== cure) {
    try {
      return { task: svc.moveToProject({ taskId: card.id, toProjectId: cure }), movedFrom: card.project_id };
    } catch (err) {
      // A live agent holds it: the report still joins it, the next one moves it.
      console.warn(`[cure-project] ${card.id} not moved to ${cure}:`, err);
    }
  }
  return { task: svc.get(card.id)!.task };
}

function noteReport(svc: CureSvc, task: Task, report: { text: string; description?: string | null; by: string }): void {
  svc.addComment({
    taskId: task.id, author: "system", kind: "service", quiet: true, projectId: task.projectId,
    content: repeatedRequestNote(report),
  });
}

/**
 * Where an automated card goes. `merged` = an open card already says this
 * fault (moved to the cure's board if it was elsewhere); `place` = create it on
 * `projectId`, with `fingerprint` when the fault has a cause of its own.
 */
export function placeCureCard(db: Database, svc: CureSvc, req: CureRequest): CurePlacement {
  const stay: CurePlacement = { kind: "place", projectId: req.projectId };
  if (!isAutomationCreator(req.createdBy) || automationGateOff()) return stay;
  const report = { text: req.text, description: req.description, by: req.createdBy };

  // The same runner again: it already has its card, whatever that card is keyed by now.
  const key = reporterKey(req.fingerprint);
  if (key && !req.allowDuplicate) {
    const known = db.query(
      `SELECT r.task_id, r.born_id FROM task_fault_reporters r JOIN tasks t ON t.id = r.task_id WHERE r.reporter_key = ? AND ${OPEN}`,
    ).get(key) as { task_id: string; born_id: string } | null;
    if (known) {
      recordReporter(db, known.task_id, known.born_id, key);
      const task = svc.get(known.task_id)!.task;
      noteReport(svc, task, report);
      return { kind: "merged", task, answerId: known.born_id };
    }
  }

  const projects = registeredProjects(db);
  const declared = req.cureRepo ? boardOfRepo(projects, req.cureRepo) : null;
  const signature = ciFaultSignature(req.text, req.fingerprint);
  // A monitored cause (`cron:*` with its own key) already knows its board and its
  // twin. Not the orphaned job: its key names the runner, so one fault is many keys.
  const monitored = req.createdBy.startsWith("cron:") && !!(req.fingerprint ?? "").trim();
  if (!signature || (monitored && signature !== ORPHAN_JOB)) return declared ? { kind: "place", projectId: declared } : stay;

  const cure = declared ?? boardNamedByReport(projects, `${req.text}\n${req.description ?? ""}`);
  // Nothing to tell this fault from the same one on another repo: no merge, no new key.
  if (!cure && !req.description?.trim()) return { ...stay, pending: true };
  const target = cure ?? req.projectId;
  const fingerprint = `${PREFIX}:${cure ?? UNKNOWN_BOARD}:${signature}`;
  if (req.allowDuplicate) return { kind: "place", projectId: target, fingerprint };

  const home = findHome(db, projects, { signature, cure, projectId: req.projectId });
  if (!home) return { kind: "place", projectId: target, fingerprint };

  // A card still under its runner key keeps that runner before the key is replaced.
  recordReporter(db, home.id, home.id, home.fingerprint);
  const { task, movedFrom } = cure ? moveToCure(db, svc, home, cure, signature) : { task: svc.get(home.id)!.task, movedFrom: undefined };
  recordReporter(db, home.id, home.id, req.fingerprint);
  noteReport(svc, task, report);
  return { kind: "merged", task, answerId: home.id, movedFrom };
}

type SettleSvc = CureSvc & Pick<TaskService, "archive" | "update" | "findClosedTwin">;

export interface SettledCard {
  task: Task;
  movedFrom?: string;
  /** The newborn card that went into `task` and left the board. */
  absorbed?: { id: string; projectId: string };
}

/**
 * The description of a fault card has arrived: if it names the cure, the card
 * goes there, or into the card that already says this fault. Null = nothing to do.
 */
export function settleCureCard(db: Database, svc: SettleSvc, taskId: string): SettledCard | null {
  if (automationGateOff()) return null;
  const card = db.query(
    `SELECT t.id, t.project_id, t.fingerprint, t.text, t.description, t.created_by, t.assigned_topic_id FROM tasks t WHERE t.id = ? AND ${OPEN}`,
  ).get(taskId) as (Omit<OpenCard, "fingerprint"> & { fingerprint: string | null; created_by: string | null; assigned_topic_id: string | null }) | null;
  if (!card?.description?.trim() || !isAutomationCreator(card.created_by)) return null;
  // Only a card nobody has placed yet: its runner key, or no key at all.
  if (card.fingerprint && !ORPHAN_KEY.test(card.fingerprint)) return null;
  const signature = ciFaultSignature(card.text, card.fingerprint);
  if (!signature) return null;
  const projects = registeredProjects(db);
  const cure = boardNamedByReport(projects, `${card.text}\n${card.description}`);
  if (!cure) return null;

  const report = { text: card.text, description: card.description, by: card.created_by! };
  const fingerprint = `${PREFIX}:${cure}:${signature}`;
  // A card somebody is working on stays: it is never folded away.
  const open = card.assigned_topic_id ? undefined : findHome(db, projects, { signature, cure, projectId: card.project_id, exclude: card.id });
  const windowDays = recurrenceWindowDays();
  const closed = open || card.assigned_topic_id || windowDays <= 0 ? null
    : svc.findClosedTwin({ projectId: cure, fingerprint, sinceMs: Date.now() - windowDays * 86_400_000, rootsOnly: true });
  if (!open && !closed) {
    recordReporter(db, card.id, card.id, card.fingerprint);
    return moveToCure(db, svc, card, cure, signature);
  }

  let settled: { task: Task; movedFrom?: string };
  if (open) {
    recordReporter(db, open.id, open.id, open.fingerprint);
    settled = moveToCure(db, svc, open, cure, signature);
    noteReport(svc, settled.task, report);
  } else {
    // The fault came back after its card closed: that card reopens, with a new round of reporters.
    db.prepare("DELETE FROM task_fault_reporters WHERE task_id = ?").run(closed!.id);
    settled = { task: reopenRecurring(svc, closed!, { projectId: cure, createdBy: report.by, description: report.description }, report.text) };
  }
  recordReporter(db, settled.task.id, card.id, card.fingerprint);
  svc.archive({ taskId: card.id, projectId: card.project_id });
  return { ...settled, absorbed: { id: card.id, projectId: card.project_id } };
}

/**
 * The card an automated caller means by `taskId`: the one that absorbed it, on
 * the board it is on now (the caller may still hold the id and board it got).
 */
export function faultCardTarget(db: Database, taskId: string): { taskId: string; projectId: string } | null {
  const row = db.query(
    `SELECT t.id, t.project_id FROM tasks t WHERE t.id = COALESCE(
       (SELECT task_id FROM task_fault_reporters WHERE born_id = ? AND task_id != born_id), ?)
     AND (t.fingerprint LIKE '${PREFIX}:%' OR EXISTS (SELECT 1 FROM task_fault_reporters r WHERE r.task_id = t.id))`,
  ).get(taskId, taskId) as { id: string; project_id: string } | null;
  return row ? { taskId: row.id, projectId: row.project_id } : null;
}

/** Other runners still report this card, so a description from one of them must not replace the card's. */
export function hasSeveralReporters(db: Database, taskId: string): boolean {
  return (db.query("SELECT COUNT(*) AS n FROM task_fault_reporters WHERE task_id = ?").get(taskId) as { n: number }).n > 1;
}

/**
 * An automated `done` on a fault card is one runner recovering: the id it sends
 * says which. True while another runner still fails, so the card stays open.
 */
export function holdAutomatedClose(db: Database, svc: Pick<TaskService, "addComment">, target: { taskId: string; projectId: string }, bornId: string): boolean {
  db.prepare(
    "UPDATE task_fault_reporters SET recovered = 1 WHERE rowid = (SELECT rowid FROM task_fault_reporters WHERE task_id = ? AND born_id = ? AND recovered = 0 LIMIT 1)",
  ).run(target.taskId, bornId);
  const failing = db.query("SELECT reporter_key FROM task_fault_reporters WHERE task_id = ? AND recovered = 0").all(target.taskId) as Array<{ reporter_key: string }>;
  if (failing.length === 0) return false;
  svc.addComment({
    taskId: target.taskId, author: "system", kind: "service", quiet: true, once: true, projectId: target.projectId,
    content: `La card resta aperta: un segnalatore è rientrato, mancano ancora ${failing.map((r) => r.reporter_key).join(", ")}.`,
  });
  return true;
}
