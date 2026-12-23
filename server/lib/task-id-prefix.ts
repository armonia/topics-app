/**
 * Short task ids. Agents quote the first 8 characters of a card id in their
 * comments (`b65c8543`), and `get_task` / `resolve_tab` used to answer 404 to
 * them. A reference of at least MIN_TASK_ID_PREFIX characters resolves to the
 * card when it is the only one starting with it; when several cards share the
 * prefix the caller gets the candidates, so it can pick the full id instead of
 * guessing.
 */
import type { Database } from "bun:sqlite";

const MIN_TASK_ID_PREFIX = 8;

export interface TaskIdCandidate {
  id: string;
  text: string;
  status: string;
}

type TaskIdPrefixMatch =
  | { kind: "none" }
  | { kind: "one"; id: string }
  | { kind: "ambiguous"; candidates: TaskIdCandidate[] };

/** Escapes the LIKE wildcards so a prefix is matched as plain text. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Looks up the cards whose id starts with `prefix`. A prefix shorter than
 * MIN_TASK_ID_PREFIX never matches: a short string would hit whole boards.
 * `projectId` (the tasks' own project id, not projects.id) narrows the search
 * when the caller is scoped to one board.
 */
function matchTaskIdPrefix(db: Database, prefix: string, projectId?: string): TaskIdPrefixMatch {
  if (prefix.length < MIN_TASK_ID_PREFIX) return { kind: "none" };
  const scope = projectId ? " AND project_id = ?" : "";
  const params: unknown[] = [`${escapeLike(prefix)}%`];
  if (projectId) params.push(projectId);
  const rows = db.query(
    `SELECT id, text, status FROM tasks WHERE id LIKE ? ESCAPE '\\'${scope} ORDER BY created_at DESC, id`,
  ).all(...(params as never[])) as TaskIdCandidate[];
  if (rows.length === 0) return { kind: "none" };
  if (rows.length === 1) return { kind: "one", id: rows[0].id };
  return { kind: "ambiguous", candidates: rows };
}

/** The candidates on one line, for an error message an agent reads. */
function describeTaskIdCandidates(candidates: TaskIdCandidate[]): string {
  return candidates.map((c) => `${c.id} [${c.status}] «${c.text}»`).join("; ");
}

/**
 * The whole GET of a task by a reference that may be a short id: the card, a
 * 404, or the 409 with the candidates.
 */
export function readTaskByRef(
  db: Database,
  ref: string,
  projectId: string | undefined,
  get: (id: string) => unknown,
  json: (body: unknown, status?: number) => Response,
): Response {
  const exact = get(ref);
  if (exact) return json(exact);
  const found = resolveTaskIdRef(db, ref, projectId);
  if ("conflict" in found) return json(found.conflict, 409);
  const got = found.id !== ref ? get(found.id) : null;
  if (!got) return json({ error: "task not found", code: "not_found" }, 404);
  return json(got);
}

/**
 * The id a GET should read, for a reference that may be a short id. Anything
 * that does not resolve to exactly one card is returned as it was, so the
 * caller's own not-found path still answers. Ambiguity is the one answer that
 * is not a 404: it comes back as the 409 body, with the candidates.
 */
export interface TaskIdConflict {
  error: string;
  code: "ambiguous_task_id";
  candidates: TaskIdCandidate[];
}

export function resolveTaskIdRef(
  db: Database,
  ref: string,
  projectId?: string,
): { id: string } | { conflict: TaskIdConflict } {
  const hit = matchTaskIdPrefix(db, ref, projectId);
  if (hit.kind === "one") return { id: hit.id };
  if (hit.kind === "ambiguous") {
    return {
      conflict: {
        error: `task id prefix ${ref} is ambiguous: ${describeTaskIdCandidates(hit.candidates)}`,
        code: "ambiguous_task_id",
        candidates: hit.candidates,
      },
    };
  }
  return { id: ref };
}
