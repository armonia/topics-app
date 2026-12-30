/**
 * One file of a run's thread, by its exact path (KANBAN-76 follow-up).
 *
 * The origin board mirrors a node's comments and the questions its agent asks, but a picture in them is a path on the
 * NODE's disk, which the origin cannot read. The path must be one the run's own words already name, never an arbitrary
 * read of this machine: the allowlist is the thread, not a directory. Shared by the paired and the delegated route.
 */
import { existsSync, statSync } from "node:fs";
import { questionImageRefs } from "../../shared/ask-images";
import type { Task } from "../services/tasks";
import type { AppContext } from "../types";

export interface MediaOwner { task: Pick<Task, "openQuestions">; comments: { media?: string[] | null }[] }

export function runMedia({ json, getMimeType }: Pick<AppContext, "json" | "getMimeType">, run: MediaOwner | null | undefined, wanted: string): Response {
  if (!run) return json({ error: "run not found", code: "not_found" }, 404);
  const named = [...run.comments.flatMap((c) => c.media ?? []), ...questionImageRefs(run.task.openQuestions ?? [])];
  if (!wanted || !named.includes(wanted)) return json({ error: "not attached to this run", code: "forbidden" }, 403);
  if (!existsSync(wanted) || statSync(wanted).isDirectory()) return json({ error: "not found", code: "not_found" }, 404);
  return new Response(Bun.file(wanted), { status: 200, headers: { "content-type": getMimeType(wanted) } });
}
