/**
 * Everything the person is told when a project's pause opens (USAGE-30): one
 * bell row, the owner's own channel and the push with its two buttons. Pulled
 * out of the boot wiring so the words and the fan-out are tested without a
 * server. Every part is best effort: a pause that cannot be announced still
 * takes effect.
 */
import { projectPauseActionBundle } from "../../shared/notify-actions";
import { quietly } from "./task-dispatcher-spend-cap";
import { measureText, pauseAlertText, topChatsSummary, type TopChatEntry } from "./project-pause-alerts";

export interface PauseAnnounceDeps {
  baseUrl: string;
  nameOf: (projectId: string) => string;
  limitOf: (projectId: string, points24h: number | null) => number | null;
  /** The unit the limit is in (omitted = points). */
  unitOf?: (projectId: string) => "points" | "currency";
  /** Points per dollar of list price, for a limit saved in currency. */
  pointsPerUsd?: () => number | null;
  /** The chats or cards weighing most on the project, heaviest first. */
  topChats: (projectId: string) => TopChatEntry[];
  recordNotice: (n: { key: string; cycle: string; title: string; body: string }) => void;
  /** Resolves true when the owner's channel took the text; void/undefined counts as "unknown, assume yes". */
  sendAlert: (text: string) => void | boolean | Promise<void | boolean>;
  /** Resolves with how many devices got the push; void counts as "unknown, assume reached". */
  sendPush: (p: { title: string; body: string; tag: string; url: string; actions: Array<{ id: string; title: string }>; requests: Record<string, unknown> }) => void | { delivered: number } | Promise<void | { delivered: number }>;
  /** Called when neither the push nor the owner's channel reached anyone, so the pause is never announced to nobody. */
  onUnreached?: (text: string) => void;
}

export function announcePauseOpened(d: PauseAnnounceDeps, projectId: string, points24h: number | null): Promise<void> {
  const name = d.nameOf(projectId);
  const limit = d.limitOf(projectId, points24h);
  const link = `${d.baseUrl}/?project=${encodeURIComponent(projectId)}`;
  let ranked: TopChatEntry[] = [];
  try { ranked = d.topChats(projectId).slice(0, 2); } catch { /* the words come out without the ranking */ }
  const unit = d.unitOf?.(projectId) ?? "points";
  const pointsPerUsd = quietly(d.pointsPerUsd);
  const used = measureText(points24h, unit, pointsPerUsd, "en");
  const limitText = measureText(limit, unit, pointsPerUsd, "en");
  const heavy = topChatsSummary(ranked);
  const attempt = (f: () => void): void => { try { f(); } catch (err) { console.warn("[project-pause] announce part failed:", (err as Error).message); } };
  attempt(() => d.recordNotice({
    key: `project-pause:${projectId}`,
    cycle: String(Date.now()),
    title: `${name}: paused at its daily limit`,
    body: `${used && limitText ? `${used} in 24 hours, limit ${limitText}` : "Over its 24 hour limit"}.${heavy ? ` Heaviest: ${heavy}.` : ""} Continue, extend or pause until tomorrow from the project.`,
  }));
  const text = pauseAlertText({ projectName: name, points24h, limit, unit, pointsPerUsd, link, topChats: ranked });
  // Each channel answers "did anyone get it": an unknown answer (void) counts as reached,
  // only an explicit refusal or an empty audience triggers the fallback.
  const reached = async (f: () => unknown, ok: (r: unknown) => boolean): Promise<boolean> => {
    try { return ok(await f()); } catch (err) { console.warn("[project-pause] announce part failed:", (err as Error).message); return false; }
  };
  const alertReached = reached(() => d.sendAlert(text), (r) => r !== false);
  const pushReached = reached(() => {
    const { actions, requests } = projectPauseActionBundle(projectId);
    return d.sendPush({ title: `${name}: in pausa`, body: text, tag: `project-pause:${projectId}`, url: link, actions, requests }); // allow-italian: push title, product default language
  }, (r) => !(r && typeof r === "object" && (r as { delivered: number }).delivered === 0));
  return Promise.all([alertReached, pushReached]).then(([a, p]) => {
    if (!a && !p) attempt(() => d.onUnreached?.(text));
  });
}
