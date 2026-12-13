import { DEFAULT_FINISHED_PHRASES, parsePhrases } from "./finished-session-archive";
import { getAppSettings } from "./app-settings";

/** What the badges count: 'needs-you' only when set so, else the lit subjects of today. */
export function resolveDockCount(s = getAppSettings()): "lit" | "needs-you" {
  return s.dockCount === "needs-you" ? "needs-you" : "lit";
}

/** Hours after which a finished subject with no question becomes seen; 0 = never. */
export function resolveFinishedSeenAfterHours(s = getAppSettings()): number {
  const n = s.finishedSeenAfterHours;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** The phrases that mark a chat as done, lowercase: the defaults when unset, none when set to `off`. */
export function resolveFinishedSessionPhrases(s = getAppSettings()): string[] {
  const raw = s.finishedSessionPhrases;
  if (raw == null) return [...DEFAULT_FINISHED_PHRASES];
  if (raw.trim().toLowerCase() === "off") return [];
  return parsePhrases(raw);
}
