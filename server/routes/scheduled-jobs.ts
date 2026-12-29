/**
 * `/api/scheduled-jobs`: the door of the scheduled-jobs engine (rule R25).
 *
 *   GET    /api/scheduled-jobs[?projectId=]   the jobs, and whether starts are paused
 *   POST   /api/scheduled-jobs                create (an id and an initial `enabled` may be given)
 *   GET    /api/scheduled-jobs/:id
 *   PATCH  /api/scheduled-jobs/:id            change; never the kind of the job or of its action
 *   DELETE /api/scheduled-jobs/:id            delete; a run in flight is stopped (`cancelled`)
 *   POST   /api/scheduled-jobs/:id/run        run now
 *   POST   /api/scheduled-jobs/:id/postpone   move the next occurrence later; for a one-time job it is a change of its schedule
 *   GET    /api/scheduled-jobs/:id/runs       the history
 *   POST   /api/scheduled-jobs/:id/convert-to-card   an agent job becomes a recurring card on the board a person names (SCHED-12)
 *   POST   /api/scheduled-jobs/starts/pause   no run starts (shutdown, planned restart: R28)
 *   POST   /api/scheduled-jobs/starts/resume
 *
 * Guests never get here: `isGuestAllowedPath` is an allowlist and this path is not in it.
 */
import { conditionalJson } from "../lib/conditional-json";
import { parseFrom, takePage } from "../../shared/list-page";
import type { AppContext, RouteHandler } from "../types";
import { JobsError, type createJobsService } from "../schedule/jobs-service";
import { readJsonObject } from "../lib/json-body";
import { ConvertError, convertAgentJobToCard } from "../schedule/convert-agent-job";
import { createChatJobSwitch } from "../schedule/chat-job-switch";
import { carriesPersonSignature, isPersonByInterface, isPersonForOwnSetting, isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { currentPersonKey } from "../lib/person-key-store";
import { resolveRequestSigner } from "../lib/request-signer";
import { effectivePolicyForTopic, type PermissionPolicy } from "../lib/permission-policy";
import { AGENT_AUTHOR_PREFIX } from "../../shared/comment-author";
import { judgeUnsignedStart, type StartJudgeOptions, type StartSubject, type StartVerdict } from "../schedule/unsigned-start";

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
  judgeOptions: StartJudgeOptions = {},
): RouteHandler {
  const { json } = ctx;
  // The chat route switches jobs on from a person's answer (SCHED-16).
  ctx.chatJobs = createChatJobSwitch(jobs);
  const body = readJsonObject;
  /** A model an agent job names must be one a provider lists: unknown = 400 with the name. */
  const checkModel = async (input: Record<string, unknown>) => {
    const model = (input.action as { model?: unknown } | undefined)?.model;
    if (typeof model !== "string" || !model.trim()) return;
    const known = await knownModels();
    if (known.length > 0 && !known.includes(model.trim())) throw new JobsError(`Unknown model "${model.trim()}".`);
  };
  /** The policy of the chat whose credential the request carries, or null when it names none. */
  const authorPolicy = (req: Request): PermissionPolicy | null => {
    const { author } = resolveRequestSigner(req, ctx.db);
    try {
      const row = ctx.db.prepare("SELECT permission_policy, project_path FROM topics WHERE id = ?").get(author.slice(AGENT_AUTHOR_PREFIX.length)) as { permission_policy: string | null; project_path: string | null } | null;
      return row && effectivePolicyForTopic(ctx.db, row);
    } catch { return null; }
  };
  /** PERMPOL-08: what would start without the signature, judged; undefined when nothing does or the owner's setting already stops it. */
  const judge = async (req: Request, subject: StartSubject | null): Promise<StartVerdict | undefined> =>
    subject && jobs.agentJobMode() === "auto" ? judgeUnsignedStart(ctx.db, subject, authorPolicy(req), judgeOptions) : undefined;
  const refused = (verdict: StartVerdict) => json({ error: verdict.reason, code: "permission_refused" }, 403);
  /**
   * The person here: their signature when a key is registered, their click on the interface when none is
   * (PERSON-SIG-16). Without a key a program that copies the interface mark passes too.
   */
  const isPerson = (req: Request) => isPersonForOwnSetting(req, ctx.db);
  /** From the app and not the person yet (a key is registered): refused, so the app signs it and sends it again. */
  const needsKey = (req: Request) => isPersonByInterface(req, ctx.db);
  // What the person decides stays theirs unless they let agents do it (`agentJobs: "auto"`). A scheduled card is in
  // the same table but that setting does not cover it: it needs the signature, as on its board. Nor does it cover a
  // job whose outcome goes to anyone but the owner.
  const reserved = (id: string, input: Record<string, unknown> = {}) =>
    jobs.agentJobMode() === "ask" || jobs.get(id).action.kind === "card" || jobs.sendsElsewhere(id, input);
  /** Who the request is from, for the row and for who switched a job off: never what the body declares. */
  const authorOf = (req: Request) => resolveRequestSigner(req, ctx.db).author;
  /**
   * The signature covers the bytes of the request, and `{enabled:true}` says nothing of what it turns on: an agent
   * could rewrite the job while the person confirms. The app sends back the `contentDigest` it read, as `seen`; a
   * signed request that starts something must, and one that differs from the job of now is refused. Asked last, with
   * no await before the write.
   */
  const outdated = (req: Request, id: string, seen: unknown, starts: boolean): Response | null => {
    if (seen === undefined ? !(starts && carriesPersonSignature(req)) : seen === jobs.get(id).contentDigest) return null;
    return json({ error: "This job changed since it was read, or the request does not say which version it means. Reload it and look again.", code: "job_changed" }, 409);
  };
  /** A change of a job, from `PATCH` or from postponing a one-time one. */
  const change = async (req: Request, id: string, input: Record<string, unknown>): Promise<Response> => {
    // Every await comes before the gates: what they read is what the update writes over.
    await checkModel(input);
    const signed = await isPerson(req);
    const start = signed ? undefined : await judge(req, jobs.startWithoutPerson(input, id));
    const stale = outdated(req, id, input.seen, signed && jobs.switchesOn(id, input));
    if (stale) return stale;
    // The app signs on a `person_only` refusal, so what the person starts or rewrites is theirs and keeps the
    // approval. The mark grants nothing: an agent that forges it is only refused.
    if (!signed && needsKey(req) && (jobs.switchesOn(id, input) || jobs.startWithoutPerson(input, id) || jobs.changesApproved(id, input))) {
      return json(personOnlyBody("starting or changing a scheduled job"), 403);
    }
    if (!signed && jobs.switchesOn(id, input)) {
      if (reserved(id, input)) return json(personOnlyBody("switching a scheduled job on"), 403);
      if (jobs.switchedOffByPerson(id)) return json(personOnlyBody("switching on a job the person switched off"), 403);
    }
    const revokeApproval = !signed && reserved(id, input) && jobs.changesApproved(id, input);
    // A flag is the person's to answer: from an agent the job waits for them.
    if (start?.verdict === "deny") return refused(start);
    return json(jobs.update(id, input, { signed, start, revokeApproval, author: authorOf(req) }));
  };
  const state = () => ({ startsPaused: starts.isPaused(), inFlight: starts.inFlight() });

  return async function scheduledJobsRouter(req, url, pathname, method) {
    if (pathname !== "/api/scheduled-jobs" && !pathname.startsWith("/api/scheduled-jobs/")) return null;
    const parts = pathname.slice("/api/scheduled-jobs".length).split("/").filter(Boolean);
    try {
      if (parts.length === 0) {
        if (method === "GET") {
          const all = jobs.list({ projectId: url.searchParams.get("projectId") ?? undefined });
          // `?from=N`: one page of the list (FEEDCOST-06).
          const from = parseFrom(url.searchParams.get("from"));
          if (from === undefined) return conditionalJson(req, { jobs: all, ...state() });
          const page = takePage(all, from);
          return conditionalJson(req, { jobs: page.rows, ...state(), next: page.next });
        }
        if (method === "POST") {
          const input = await body(req);
          // The service decides, with the owner's `agentJobs` setting, whether an unsigned job starts or waits for them.
          const signed = await isPerson(req);
          await checkModel(input);
          // Only a registered key can answer the 403: with none the job is saved all the same and waits to be switched on.
          if (!signed && needsKey(req) && input.enabled !== false && (await currentPersonKey())) return json(personOnlyBody("creating a scheduled job that is on"), 403);
          const start = signed ? undefined : await judge(req, jobs.startWithoutPerson(input));
          if (start?.verdict === "deny") return refused(start);
          return json(jobs.create(input, { signed, start, author: authorOf(req) }), 201);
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
        if (method === "PATCH") return await change(req, id, await body(req));
        if (method === "DELETE") {
          // Deleted and made again, a job the person switched off would be on: the deletion is theirs too.
          const signed = await isPerson(req);
          if (!signed && jobs.switchedOffByPerson(id)) return json(personOnlyBody("deleting a job the person switched off"), 403);
          jobs.remove(id);
          return json({ ok: true });
        }
        return null;
      }
      if (parts.length === 2 && method === "POST" && parts[1] === "run") {
        // Running a job that is off is switching it on for one run.
        const { seen } = await body(req);
        const signed = await isPerson(req);
        const start = signed ? undefined : await judge(req, jobs.startWithoutPerson({ enabled: true }, id));
        const stale = outdated(req, id, seen, signed && !jobs.get(id).enabled);
        if (stale) return stale;
        if (!jobs.get(id).enabled && !signed && (needsKey(req) || reserved(id) || jobs.switchedOffByPerson(id))) return json(personOnlyBody("running a job that is switched off"), 403);
        if (start && start.verdict !== "allow") return refused(start);
        return json(jobs.runNow(id, { signed, start }), 202);
      }
      if (parts.length === 2 && method === "POST" && parts[1] === "postpone") {
        const input = await body(req);
        const moved = jobs.postponement(id, input);
        return moved ? await change(req, id, { ...moved, seen: input.seen }) : json(jobs.postpone(id, input));
      }
      if (parts.length === 2 && method === "POST" && parts[1] === "convert-to-card") {
        // The destination board is a person's confirmation, never an agent's guess.
        if (!(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("converting a scheduled job into a card"), 403);
        const { projectId, seen } = await body(req);
        const stale = outdated(req, id, seen, true);
        if (stale) return stale;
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
