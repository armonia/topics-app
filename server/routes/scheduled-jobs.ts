/**
 * `/api/scheduled-jobs`: the door of the scheduled-jobs engine (rule R25).
 *
 *   GET    /api/scheduled-jobs[?projectId=]   the jobs, and whether starts are paused
 *   POST   /api/scheduled-jobs                create (an id and an initial `enabled` may be given)
 *   GET    /api/scheduled-jobs/:id
 *   PATCH  /api/scheduled-jobs/:id            change; never the kind of the job or of its action
 *   DELETE /api/scheduled-jobs/:id            delete; a run in flight is stopped (`cancelled`)
 *   POST   /api/scheduled-jobs/:id/run        run now
 *   POST   /api/scheduled-jobs/:id/postpone   move the next occurrence later, the job stays as it is
 *   GET    /api/scheduled-jobs/:id/runs       the history
 *   POST   /api/scheduled-jobs/:id/convert-to-card   an agent job becomes a recurring card on the board a person names (SCHED-12)
 *   POST   /api/scheduled-jobs/starts/pause   no run starts (shutdown, planned restart: R28)
 *   POST   /api/scheduled-jobs/starts/resume
 *
 * Guests never get here: `isGuestAllowedPath` is an allowlist and this path is not in it.
 */
import { conditionalJson } from "../lib/conditional-json";
import type { AppContext, RouteHandler } from "../types";
import { JobsError, type createJobsService } from "../schedule/jobs-service";
import { readJsonObject } from "../lib/json-body";
import { ConvertError, convertAgentJobToCard } from "../schedule/convert-agent-job";
import { isPersonByInterface, isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { currentPersonKey } from "../lib/person-key-store";

export interface StartsControl {
  pauseStarts(): void;
  resumeStarts(): void;
  isPaused(): boolean;
  inFlight(): number;
}

export function createScheduledJobsRouter(
  ctx: AppContext, jobs: ReturnType<typeof createJobsService>, starts: StartsControl,
  /** Every model id the providers know right now; an empty answer means nothing can be checked. */
  knownModels: () => Promise<string[]> = async () => [],
): RouteHandler {
  const { json } = ctx;
  const body = readJsonObject;
  /** A model an agent job names must be one a provider lists: unknown = 400 with the name. */
  const checkModel = async (input: Record<string, unknown>) => {
    const model = (input.action as { model?: unknown } | undefined)?.model;
    if (typeof model !== "string" || !model.trim()) return;
    const known = await knownModels();
    if (known.length > 0 && !known.includes(model.trim())) throw new JobsError(`Unknown model "${model.trim()}".`);
  };
  const state = () => ({ startsPaused: starts.isPaused(), inFlight: starts.inFlight() });

  return async function scheduledJobsRouter(req, url, pathname, method) {
    if (pathname !== "/api/scheduled-jobs" && !pathname.startsWith("/api/scheduled-jobs/")) return null;
    const parts = pathname.slice("/api/scheduled-jobs".length).split("/").filter(Boolean);
    try {
      if (parts.length === 0) {
        if (method === "GET") return conditionalJson(req, { jobs: jobs.list({ projectId: url.searchParams.get("projectId") ?? undefined }), ...state() });
        if (method === "POST") {
          const input = await body(req);
          // What runs by itself runs unseen. With a key registered the person asking for a running job is told to
          // sign (the app and the PWA retry on `person_only`); any other job is born off and the person switches it on.
          if (!(await isVerifiedPerson(req, ctx.db))) {
            if (input.enabled !== false && isPersonByInterface(req, ctx.db) && (await currentPersonKey())) return json(personOnlyBody("creating a scheduled job that runs"), 403);
            input.enabled = false;
          }
          await checkModel(input);
          return json(jobs.create(input), 201);
        }
        return null;
      }
      if (parts[0] === "starts" && parts.length === 2 && method === "POST") {
        if (parts[1] === "pause") starts.pauseStarts();
        else if (parts[1] === "resume") starts.resumeStarts();
        else return null;
        return json(state());
      }
      const id = decodeURIComponent(parts[0]);
      if (parts.length === 1) {
        if (method === "GET") return json(jobs.get(id));
        if (method === "PATCH") {
          const input = await body(req);
          // Switching a job ON is a control on the agents: what runs by itself runs unseen.
          if (input.enabled === true && !(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("switching a scheduled job on"), 403);
          await checkModel(input); return json(jobs.update(id, input));
        }
        if (method === "DELETE") { jobs.remove(id); return json({ ok: true }); }
        return null;
      }
      if (parts.length === 2 && method === "POST" && parts[1] === "run") return json(jobs.runNow(id), 202);
      if (parts.length === 2 && method === "POST" && parts[1] === "postpone") return json(jobs.postpone(id, await body(req)));
      if (parts.length === 2 && method === "POST" && parts[1] === "convert-to-card") {
        // The destination board is a person's confirmation, never an agent's guess.
        if (!(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("converting a scheduled job into a card"), 403);
        const projectId = (await body(req)).projectId;
        convertAgentJobToCard(ctx.db, id, typeof projectId === "string" ? projectId : null);
        return json(jobs.get(id));
      }
      if (parts.length === 2 && method === "GET" && parts[1] === "runs") {
        const limit = Number(url.searchParams.get("limit"));
        return json({ runs: jobs.runs(id, Number.isFinite(limit) && limit > 0 ? limit : undefined) });
      }
      return null;
    } catch (error) {
      if (error instanceof JobsError) return json({ error: error.message }, error.status);
      if (error instanceof ConvertError) return json({ error: error.message }, 400);
      throw error;
    }
  };
}
