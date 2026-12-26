/**
 * The delivery setting of the app (`scheduledDelivery`, one JSON text) and its
 * fallback (rule R21). Nothing in it names a service, a channel or a person:
 * the adapter is whatever command the owner of the installation writes here.
 *
 *   {
 *     "adapter": { "argv": ["/abs/send", "--to", "{chat}"], "env": { "TOKEN_FILE": "/abs/x" } },
 *     "owner":   { "channel": "...", "chat": "...", "thread": "" },
 *     "quietHours": { "from": "22:00", "to": "08:00", "tz": "Europe/Rome" },
 *     "agentJobs": "ask",
 *     "digest":  { "hours": [9, 14, 19], "maxDecisions": 5, "maxLines": 28, "tz": "" }
 *   }
 *
 * With no `adapter`, the environment variable `TOPICS_OWNER_ALERT_COMMAND` (a
 * JSON argv, shared with the project-quota alert) is used. With neither, nothing
 * leaves the app and the outcome stays in Topics.
 *
 * `digest` turns on the decision digest (`server/digest/`): a numbered summary of
 * what waits for the owner, sent to the owner destination at the local `hours`
 * (0 to 23, in `digest.tz`, else the quiet-hours zone, else the device's). No hours = no digest.
 * `maxDecisions` (default 5) is how many questions are shown with their options,
 * `maxLines` (default 28) caps the whole text.
 */
import { deviceTimeZone } from "../../lib/device-time-zone";

export interface AdapterConfig { argv: string[]; env: Record<string, string> }
export interface Destination { channel: string; chat: string; thread: string }
export interface QuietHours { from: string; to: string; tz: string | null }
export type AgentJobMode = "ask" | "auto";
export interface DigestSettings { hours: number[]; maxDecisions: number; maxLines: number; tz: string | null }

export interface DeliverySettings {
  adapter: AdapterConfig | null;
  owner: Destination | null;
  quietHours: QuietHours | null;
  agentJobs: AgentJobMode;
  /** The decision digest; null = off. */
  digest: DigestSettings | null;
}

export const OWNER_ALERT_ENV = "TOPICS_OWNER_ALERT_COMMAND";
const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const text = (value: unknown) => (typeof value === "string" ? value : "");
/** The owner when the fallback variable IS the delivery: its command knows where to send, so nothing is filled in. */
const NO_DESTINATION: Destination = { channel: "", chat: "", thread: "" };

const badZones = new Set<string>();
/** A zone name `Intl` rejects would throw at every use; it is refused once, here, and logged once. */
function zoneIsValid(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); return true; } catch {
    if (!badZones.has(tz)) { badZones.add(tz); console.warn(`[schedule] quiet hours ignored: "${tz}" is not a time zone.`); }
    return false;
  }
}

function adapterOf(value: unknown): AdapterConfig | null {
  if (!value || typeof value !== "object") return null;
  const { argv, env } = value as { argv?: unknown; env?: unknown };
  if (!Array.isArray(argv) || !argv.length || !argv.every((item) => typeof item === "string") || !(argv[0] as string).trim()) return null;
  const clean: Record<string, string> = {};
  for (const [name, item] of Object.entries((env ?? {}) as Record<string, unknown>)) if (typeof item === "string") clean[name] = item;
  return { argv: argv as string[], env: clean };
}

const boundedInt = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;

/** Hours that are not whole numbers between 0 and 23 are dropped; none left = the digest is off. */
function digestOf(value: unknown): DigestSettings | null {
  if (!value || typeof value !== "object") return null;
  const { hours, maxDecisions, maxLines, tz } = value as { hours?: unknown; maxDecisions?: unknown; maxLines?: unknown; tz?: unknown };
  const clean = Array.isArray(hours) ? [...new Set(hours.filter((h): h is number => Number.isInteger(h) && h >= 0 && h <= 23))].sort((a, b) => a - b) : [];
  if (!clean.length) return null;
  const zone = text(tz);
  return { hours: clean, maxDecisions: boundedInt(maxDecisions, 1, 20, 5), maxLines: boundedInt(maxLines, 8, 200, 28), tz: zone && zoneIsValid(zone) ? zone : null };
}

/** The fallback variable holds a JSON argv. Anything else is read as no adapter, never as a shell line. */
function adapterFromEnv(env: Record<string, string | undefined>): AdapterConfig | null {
  const raw = env[OWNER_ALERT_ENV]?.trim();
  if (!raw) return null;
  try { return adapterOf({ argv: JSON.parse(raw) }); } catch { return null; }
}

/** Two clocks and a time zone (absent = the device's). Null when any of them cannot be read. */
export function parseQuietHours(raw: unknown): QuietHours | null {
  const quiet = raw as Record<string, unknown> | null | undefined;
  const zone = text(quiet?.tz);
  if (!quiet || !CLOCK.test(text(quiet.from)) || !CLOCK.test(text(quiet.to)) || (zone && !zoneIsValid(zone))) return null;
  return { from: text(quiet.from), to: text(quiet.to), tz: zone || null };
}

export function parseDeliverySettings(raw: string | null | undefined, env: Record<string, string | undefined> = process.env): DeliverySettings {
  let value: Record<string, unknown> = {};
  try { const parsed = raw ? JSON.parse(raw) : {}; if (parsed && typeof parsed === "object") value = parsed as Record<string, unknown>; } catch { /* unreadable = nothing set */ }
  const owner = value.owner as Record<string, unknown> | undefined;
  const configured = adapterOf(value.adapter);
  const fromEnv = configured ? null : adapterFromEnv(env);
  return {
    adapter: configured ?? fromEnv,
    // With no setting at all, the variable of the project alerts is the delivery to the owner too (R21).
    owner: owner && typeof owner === "object" ? { channel: text(owner.channel), chat: text(owner.chat), thread: text(owner.thread) } : fromEnv ? NO_DESTINATION : null,
    quietHours: parseQuietHours(value.quietHours),
    agentJobs: value.agentJobs === "auto" ? "auto" : "ask",
    digest: digestOf(value.digest),
  };
}

const minutesOf = (clock: string) => { const [hours, minutes] = clock.split(":").map(Number); return hours * 60 + minutes; };

/** The wall-clock minute of `at` in `tz` (the device's zone, read now, when none is set). */
export function localClock(at: Date, tz: string | null): { minute: number; day: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz ?? deviceTimeZone(), hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  return { minute: Number(part("hour")) * 60 + Number(part("minute")), day: `${part("year")}-${part("month")}-${part("day")}` };
}

/** True while `at` falls in the quiet window; the window may cross midnight. */
export function isQuietNow(quiet: QuietHours | null, at: Date): boolean {
  if (!quiet) return false;
  const from = minutesOf(quiet.from);
  const to = minutesOf(quiet.to);
  if (from === to) return false;
  const { minute } = localClock(at, quiet.tz);
  return from < to ? minute >= from && minute < to : minute >= from || minute < to;
}
