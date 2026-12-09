/**
 * The decision digest on the app's own pieces: the needs-you list, the
 * scheduled jobs, the owner delivery adapter and the board's comment route.
 * Off until `scheduledDelivery.digest.hours` is set; only the primary sends.
 */
import { createDigestRouter } from "../routes/digest";
import { boardCommentPoster, cardQuestionOf, createDigestService } from "../digest/service";
import { DIGEST_STATE, instanceEntryPath } from "../lib/instance-files";
import { isThisServerPrimary } from "../lib/primary-role";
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

export function bootDigest(ctx: AppContext, deps: DigestWiringDeps) {
  const digest = createDigestService({
    settings: deps.scheduleDelivery.settings,
    rows: deps.needsYouList,
    cardOf: (taskId) => {
      const got = createTaskService(ctx.db).get(taskId);
      if (!got?.task) return null;
      const projectId = got.task.projectId;
      return { projectId, group: ctx.projectStore.get(projectId)?.name ?? projectId, question: cardQuestionOf(got.comments) };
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
  return { digestRouter: createDigestRouter(ctx, { digest }) };
}
