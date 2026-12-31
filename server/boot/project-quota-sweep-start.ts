/**
 * Starts the periodic opener of project pauses (USAGE-32/30) and fans a
 * transition out to everyone who has to see it: the `project:quota` frame to
 * every window, one bell row per pause, and the owner's own channel outside
 * the app (silent unless `TOPICS_OWNER_ALERT_COMMAND` is configured).
 */
import { recordSystemNotice } from "../attention/system-notices";
import { sendOwnerAlert, parseOwnerAlertCommand } from "../services/project-pause-alerts";
import { announcePauseOpened } from "../services/project-pause-announce";
import { sendNotice } from "../push-service";
import { lastPointsPerUsd, sharedProjectQuota, sharedProjectQuotaAsync } from "../usage/project-quota";
import { projectPauseInfo } from "../services/project-pause";
import { runProjectQuotaPauseSweep } from "../services/project-quota-sweep";
import { fireProjectResumed } from "../services/turn-gate";
import { deliverPauseToOwner } from "../services/project-pause-fallback";
import { getAppSettings } from "../services/app-settings";
import { createDeliveryRegistry } from "../schedule/deliver/registry";
import { createSender } from "../schedule/deliver/send";
import { parseDeliverySettings } from "../../server/schedule/deliver/settings";
import type { AppContext } from "../types";
import { bootTimerDelay } from "../lib/boot-timer-delay";

const SWEEP_EVERY_MS = 60_000;
const SWEEP_DELAY_MS = 45_000;

export function startProjectQuotaSweep(ctx: AppContext, baseUrl: string): void {
  const nameOf = (projectId: string): string => {
    try {
      return (ctx.db.query("SELECT name FROM projects WHERE id = ?").get(projectId) as { name?: string } | null)?.name || projectId;
    } catch { return projectId; }
  };
  const broadcast = (projectId: string, points24h: number | null): void => {
    const info = projectPauseInfo(ctx.db, projectId, points24h);
    ctx.broadcastToAll({ type: "project:quota", projectId, paused: info.paused, reason: info.reason, limit: info.limit, points24h: info.points24h, measureUnit: info.measureUnit });
  };

  const topChatsOf = (projectId: string) => {
    const row = sharedProjectQuota(ctx.db)?.data.projects.find((p) => p.projectId === projectId);
    return (row?.topChats ?? []).slice(0, 2).map((c) => ({ title: c.title, surface: c.surface, points24h: c.points24h, model: c.model ?? null }));
  };

  const deliverySettings = () => parseDeliverySettings(getAppSettings().scheduledDelivery);
  const ownerSender = createSender({ registry: createDeliveryRegistry(ctx.db, () => new Date()), settings: deliverySettings });

  function run(): void {
    try {
      runProjectQuotaPauseSweep(ctx.db, {
        onPauseOpened: (projectId, points24h) => {
          broadcast(projectId, points24h);
          void announcePauseOpened({
            baseUrl,
            nameOf,
            limitOf: (id, points) => projectPauseInfo(ctx.db, id, points).limit,
            unitOf: (id) => projectPauseInfo(ctx.db, id, null).measureUnit,
            pointsPerUsd: () => lastPointsPerUsd(ctx.db),
            topChats: topChatsOf,
            recordNotice: recordSystemNotice,
            sendAlert: (text) => sendOwnerAlert(parseOwnerAlertCommand(), text),
            sendPush: (p) => sendNotice("look", p as never),
            onUnreached: (text) => {
              const title = `${nameOf(projectId)}: project paused at its quota limit`;
              // The bell is where the pause was already recorded and nobody read it: the delivery adapter comes first, the bell is the last resort.
              void deliverPauseToOwner({ sender: ownerSender, settings: deliverySettings }, projectId, title, text).then((sent) => {
                if (sent) return;
                console.warn("[project-pause] no push, owner command or delivery adapter reached anyone: the pause stays on the bell");
                recordSystemNotice({ key: `project-pause-unreached:${projectId}`, cycle: String(Date.now()), title: "A project is paused and nobody was notified", body: text });
              });
            },
          }, projectId, points24h);
        },
        onPauseClosed: (projectId, points24h) => {
          broadcast(projectId, points24h);
          fireProjectResumed(projectId);
        },
      });
    } catch (err) {
      console.warn("[project-quota] sweep round skipped:", (err as Error).message);
    }
  }

  setTimeout(() => {
    // The first reading is computed in a Worker: wait for it so the first round has something to read.
    void sharedProjectQuotaAsync(ctx.db).then(run, run);
    setInterval(run, SWEEP_EVERY_MS).unref?.();
  }, bootTimerDelay(SWEEP_DELAY_MS)).unref?.();
}
