/**
 * Every source of tools a harness session pays for (CTX-TOOLS-01): its startup
 * weight, how many sessions of the last 30 days called it, and its lever.
 * `GET /api/tool-sources` answers `ToolSourcesResponse`; System › Tools and
 * System › Harness draw the same row from it.
 */
import type { SkillState } from "./harness-startup";

export const USAGE_WINDOW_DAYS = 30;

export type ToolSourceKind = "server" | "gateway-child" | "connector" | "builtin" | "skill" | "catalog";

/** What the person can do about a source; absent when nothing can be done from here. */
export type ToolLever =
  /** `permissions.deny` of the user settings, written through `/api/harness-startup/switch`. */
  | { type: "deny"; rule: string; on: boolean }
  /** A child of a configured gateway: parked (not mounted at start) or mounted; `null` when the gateway did not answer. */
  | { type: "park"; gateway: string; child: string; parked: boolean | null }
  /** `skillOverrides` of the user settings. */
  | { type: "skill"; skill: string; state: SkillState | null }
  /** A connector only the person can switch off, in the app that owns it. */
  | { type: "external" }
  /** A file the agents read when they need it: nothing to switch. */
  | { type: "on-request" };

export interface ToolSource {
  /** Stable key: `server:<name>`, `child:<gateway>/<child>`, `builtin:<tool>`, `skill:<name>`, `catalog`. */
  id: string;
  kind: ToolSourceKind;
  label: string;
  /** The gateway a child belongs to. */
  gateway?: string;
  /** Startup weight in tokens; null when the measured session did not load it (parked, denied) or it is not measured. */
  tokens: number | null;
  /** Sessions of the last 30 days that called it; null when usage is not counted for this kind. */
  sessions: number | null;
  lever?: ToolLever;
  /** The catalog file's path. */
  path?: string;
}

export interface ToolSourcesResponse {
  windowDays: number;
  /** Sessions seen in the window, the denominator of every `sessions`. */
  sessionsTotal: number;
  /** Files still waiting for their first scan: the counts are partial while above zero. */
  scanPending: number;
  /** The session the weights come from; null when none recorded its request. */
  measuredSession: string | null;
  sources: ToolSource[];
  settingsInvalid: boolean;
}
