/**
 * The decision digest on the app's own pieces: the needs-you list, the
 * scheduled jobs, the owner delivery adapter and the board's comment route.
 * Off until `scheduledDelivery.digest.hours` is set; only the primary sends.
 */
import { boardCommentPoster, cardQuestionOf, createDigestService } from "../digest/service";
import { DIGEST_STATE, instanceEntryPath } from "../../scripts/lib/instance-files";
import { isThisServerPrimary } from "../../scripts/lib/db/primary-role";
import { createTaskService } from "../services/tasks";
import type { NeedsYouRow } from "../../shared/needs-you";
import type { createScheduleDelivery } from "../schedule/deliver/wiring";
import type { createJobsService } from "../schedule/jobs-service";
import type { AppContext, RouteHandler } from "../types";

const TICK_MS = 5 * 60_000;

export interface DigestWiringDeps {
  needsYouList: () => NeedsYouRow[];
  scheduleDelivery: ReturnType<typeof createScheduleDelivery>;
  scheduledJobs: ReturnType<typeof createJobsService>;
  tasksRouter: RouteHandler;
}

/** The project as a person reads it: its name, never its id or slug. Legacy ids carry a random suffix, so the bare slug is tried too. */
export function projectLabel(ctx: Pick<AppContext, "projectStore">, projectId: string): string {
  const all = ctx.projectStore.list();
  const bare = projectId.replace(/-[a-z0-9]{5,7}$/, "");
  const hit = ctx.projectStore.get(projectId) ?? all.find((p) => p.slug === projectId || p.slug === bare || p.name === bare);
  return hit?.name ?? "";
}

export function bootDigest(ctx: AppContext, deps: DigestWiringDeps) {
  const digest = createDigestService({
    settings: deps.scheduleDelivery.settings,
    rows: deps.needsYouList,
    cardOf: (taskId) => {
      const got = createTaskService(ctx.db).get(taskId);
      if (!got?.task) return null;
      const projectId = got.task.projectId;
      return { projectId, group: projectLabel(ctx, projectId), question: cardQuestionOf(got.comments) };
    },
    jobs: () => deps.scheduledJobs.list(),
    stateFile: instanceEntryPath(DIGEST_STATE, { appDataDir: ctx.APP_DATA_DIR }),
    send: deps.scheduleDelivery.sender,
    postCardComment: boardCommentPoster(deps.tasksRouter),
  });
  setInterval(() => {
    if (!isThisServerPrimary()) return;
    void digest.tick().catch((error) => console.warn("[digest] tick failed:", (error as Error)?.message || error));
  }, TICK_MS).unref();
  return { digest };
}
