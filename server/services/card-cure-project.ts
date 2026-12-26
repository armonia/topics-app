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
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { projectIdForPath } from "../../shared/board-base";
import { automationGateOff, isAutomationCreator, repeatedRequestNote } from "./card-dedupe";
import type { Task } from "./task-shapes";
import type { TaskService } from "./tasks-service-types";

const PREFIX = "ci-fault";
const UNKNOWN_BOARD = "?";
const ORPHAN_JOB = "orphan-job";
/** The maintainer loop keys this fault once per runner (`<prefix>-ci-orfano-<runner>`). */
const ORPHAN_KEY = /(^|-)ci-orfano-/;

/** A machine name ends in a number ("topics-ci-2"); `runner <name>` covers the others. */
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
  if (ORPHAN_KEY.test(fingerprint ?? "")) return ORPHAN_JOB;
  if (!RUNNER_OR_CI.test(t)) return null;
  if (isOrphanedJob(t)) return ORPHAN_JOB;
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
  // Runner names go first: "topics-ci-2" must not read as a project called "topics".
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
  | { kind: "merged"; task: Task; movedFrom?: string }
  | { kind: "place"; projectId: string; fingerprint?: string };

type CureSvc = Pick<TaskService, "get" | "addComment" | "moveToProject">;

/**
 * Where an automated card goes. `merged` = an open card already says this
 * fault (moved to the cure's board if it was elsewhere); `place` = create it on
 * `projectId`, with `fingerprint` when the fault has a cause of its own.
 */
export function placeCureCard(db: Database, svc: CureSvc, req: CureRequest): CurePlacement {
  const stay: CurePlacement = { kind: "place", projectId: req.projectId };
  if (!isAutomationCreator(req.createdBy) || automationGateOff()) return stay;
  const projects = registeredProjects(db);
  const declared = req.cureRepo ? boardOfRepo(projects, req.cureRepo) : null;
  const signature = ciFaultSignature(req.text, req.fingerprint);
  // A monitored cause (`cron:*` with its own key) already knows its board and its
  // twin. Not the orphaned job: its key names the runner, so one fault is many keys.
  const monitored = req.createdBy.startsWith("cron:") && !!(req.fingerprint ?? "").trim();
  if (!signature || (monitored && signature !== ORPHAN_JOB)) return declared ? { kind: "place", projectId: declared } : stay;

  const cure = declared ?? boardNamedByReport(projects, `${req.text}\n${req.description ?? ""}`);
  const target = cure ?? req.projectId;
  const fingerprint = `${PREFIX}:${cure ?? UNKNOWN_BOARD}:${signature}`;
  if (req.allowDuplicate) return { kind: "place", projectId: target, fingerprint };

  // Cards opened before this rule still carry the per-runner key: they join too.
  const perRunnerKey = signature === ORPHAN_JOB ? "%ci-orfano-%" : null;
  const open = db.query(
    "SELECT id, project_id, fingerprint FROM tasks WHERE (fingerprint LIKE ? OR fingerprint LIKE ?) AND archived = 0 AND status != 'done' AND parent_task_id IS NULL ORDER BY created_at ASC",
  ).all(`${PREFIX}:%:${signature}`, perRunnerKey) as Array<{ id: string; project_id: string; fingerprint: string }>;
  const boardInKey = (key: string) =>
    key.startsWith(`${PREFIX}:`) ? key.slice(PREFIX.length + 1, key.length - signature.length - 1) : UNKNOWN_BOARD;
  // The same words about two repos are two faults: a card joins only if its cure
  // is this one or unknown. A report that names no cure also joins the only card
  // there is: the opener on the wrong board is exactly the one who cannot name it.
  const twin = open.find((row) => {
    const theirs = boardInKey(row.fingerprint);
    return theirs === UNKNOWN_BOARD || (cure ? theirs === cure : row.project_id === req.projectId);
  }) ?? (!cure && new Set(open.map((row) => row.project_id)).size === 1 ? open[0] : undefined);
  if (!twin) return { kind: "place", projectId: target, fingerprint };

  let task = svc.get(twin.id)!.task;
  let movedFrom: string | undefined;
  if (cure) {
    db.prepare("UPDATE tasks SET fingerprint = ? WHERE id = ?").run(fingerprint, twin.id);
    if (twin.project_id !== cure) {
      try {
        task = svc.moveToProject({ taskId: twin.id, toProjectId: cure });
        movedFrom = twin.project_id;
      } catch (err) {
        // A live agent holds it: the report still joins it, the next one moves it.
        console.warn(`[cure-project] ${twin.id} not moved to ${cure}:`, err);
      }
    }
  }
  svc.addComment({
    taskId: twin.id, author: "system", kind: "service", quiet: true, projectId: task.projectId,
    content: repeatedRequestNote({ text: req.text, description: req.description, by: req.createdBy }),
  });
  return { kind: "merged", task, movedFrom };
}
