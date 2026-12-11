/**
 * Everything the person is told when a project's pause opens (USAGE-30): one
 * bell row, the owner's own channel and the push with its two buttons. Pulled
 * out of the boot wiring so the words and the fan-out are tested without a
 * server. Every part is best effort: a pause that cannot be announced still
 * takes effect.
 */
import { projectPauseActionBundle } from "../../shared/notify-actions";
import { measureText, pauseAlertText, topChatsSummary, type TopChatEntry } from "./project-pause-alerts";

export interface PauseAnnounceDeps {
  baseUrl: string;
  nameOf: (projectId: string) => string;
  limitOf: (projectId: string, points24h: number | null) => number | null;
  /** The day's quota in points, when known. */
  dayQuotaOf?: () => number | null;
  /** The unit the limit is in (omitted = points). */
  unitOf?: (projectId: string) => "points" | "currency";
  /** The chats or cards weighing most on the project, heaviest first. */
  topChats: (projectId: string) => TopChatEntry[];
  recordNotice: (n: { key: string; cycle: string; title: string; body: string }) => void;
  sendAlert: (text: string) => void;
  sendPush: (p: { title: string; body: string; tag: string; url: string; actions: Array<{ id: string; title: string }>; requests: Record<string, unknown> }) => void;
}

export function announcePauseOpened(d: PauseAnnounceDeps, projectId: string, points24h: number | null): void {
  const name = d.nameOf(projectId);
  const limit = d.limitOf(projectId, points24h);
  const link = `${d.baseUrl}/?project=${encodeURIComponent(projectId)}`;
  let ranked: TopChatEntry[] = [];
  try { ranked = d.topChats(projectId).slice(0, 2); } catch { /* the words come out without the ranking */ }
  const unit = d.unitOf?.(projectId) ?? "points";
  const heavy = topChatsSummary(ranked);
  const dayQuota = d.dayQuotaOf?.() ?? null;
  const attempt = (f: () => void): void => { try { f(); } catch (err) { console.warn("[project-pause] announce part failed:", (err as Error).message); } };
  attempt(() => d.recordNotice({
    key: `project-pause:${projectId}`,
    cycle: String(Date.now()),
    title: `${name}: paused at its daily limit`,
    body: `${measureText(points24h, unit)} in 24 hours, limit ${measureText(limit, unit)}${dayQuota === null || unit !== "points" ? "" : ` (today's quota ${measureText(dayQuota)})`}.${heavy ? ` Heaviest: ${heavy}.` : ""} Continue, extend or pause until tomorrow from the project.`,
  }));
  const text = pauseAlertText({ projectName: name, points24h, limit, unit, link, dayQuotaPoints: dayQuota, topChats: ranked });
  attempt(() => d.sendAlert(text));
  attempt(() => {
    const { actions, requests } = projectPauseActionBundle(projectId);
    d.sendPush({ title: `${name}: in pausa`, body: text, tag: `project-pause:${projectId}`, url: link, actions, requests }); // allow-italian: push title, product default language
  });
}
