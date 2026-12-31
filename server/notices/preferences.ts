/**
 * The notice preferences of a person: read, checked, written. A missing row, or
 * a row that cannot be read, is the default: the error goes towards the notice
 * too many, never the one lost.
 */
import type { Database } from "bun:sqlite";
import { DECIDE_AGAIN_MINUTES, NOTICE_REPEAT_MAX, NOTICE_SOUND_IDS, noticeSoundIdOf, OWN_SOUND_ID, type DecideAgainMinutes, type NoticeType } from "../../shared/notice-routing";
import { actingPersonId } from "../../scripts/lib/orgs";
import { parseQuietHours } from "../../server/schedule/deliver/settings";
import { DEFAULT_NOTICE_PREFERENCE, type NoticePreference } from "./routing";

/** The key of an installation that has no owner row yet. */
const NO_PERSON = "owner";

/**
 * Whose preferences a device follows. A guest device with no person gets a key
 * of its own: `actingPersonId` would answer with the owner of the machine.
 * `role` is the request's, already resolved by the gate.
 */
export function noticePersonOf(db: Database, deviceId: string | null | undefined, role?: "owner" | "guest"): string {
  if (deviceId) {
    // A read that fails must not take the notice with it: it follows the owner's choices.
    let device: { person_id: string | null } | null;
    try { device = db.query("SELECT person_id FROM devices WHERE id = ?").get(deviceId) as typeof device; } catch { device = null; }
    if (device?.person_id) return device.person_id;
    if (role === "guest") return `device:${deviceId}`;
  }
  return actingPersonId(db as never, null) ?? NO_PERSON;
}

interface PreferenceRow {
  mac: number; phone: number; sound: number; sound_id: string; sound_volume: number; sound_repeat: number;
  quiet_from: string | null; quiet_to: string | null; quiet_tz: string | null; sound_again_min: number | null;
}

export function readNoticePreference(db: Database, personId: string, type: NoticeType): NoticePreference {
  let row: PreferenceRow | null = null;
  try {
    row = db.query("SELECT mac, phone, sound, sound_id, sound_volume, sound_repeat, quiet_from, quiet_to, quiet_tz, sound_again_min FROM notice_preferences WHERE person_id = ? AND type = ?")
      .get(personId, type) as PreferenceRow | null;
  } catch (err) {
    console.warn("[notices] preferences unreadable, defaults used:", (err as Error)?.message || err);
  }
  if (!row) return DEFAULT_NOTICE_PREFERENCE;
  return {
    mac: row.mac !== 0,
    phone: row.phone !== 0,
    sound: {
      on: row.sound !== 0,
      // A sound a later release added and this one does not know.
      id: noticeSoundIdOf(row.sound_id) ?? DEFAULT_NOTICE_PREFERENCE.sound.id,
      volume: row.sound_volume,
      repeat: row.sound_repeat,
      quietHours: parseQuietHours({ from: row.quiet_from, to: row.quiet_to, tz: row.quiet_tz }),
      againMin: againMinOf(row.sound_again_min),
    },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const wholeIn = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

const againMinOf = (v: unknown): DecideAgainMinutes | null => ((DECIDE_AGAIN_MINUTES as readonly unknown[]).includes(v) ? (v as DecideAgainMinutes) : null);

/** `current` with the fields of `patch` on top, or the reason the patch is refused. Unknown fields are refused too. */
export function patchNoticePreference(current: NoticePreference, patch: unknown, type: NoticeType): NoticePreference | { error: string } {
  if (!isRecord(patch) || Object.keys(patch).length === 0) return { error: "nothing to update" };
  const next: NoticePreference = { ...current, sound: { ...current.sound } };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "mac" || key === "phone") {
      if (typeof value !== "boolean") return { error: `${key} must be a boolean` };
      next[key] = value;
    } else if (key === "sound") {
      if (!isRecord(value)) return { error: "sound must be an object" };
      const error = patchSound(next.sound, value, type);
      if (error) return { error };
    } else return { error: `unknown field: ${key}` };
  }
  return next;
}

function patchSound(sound: NoticePreference["sound"], patch: Record<string, unknown>, type: NoticeType): string | null {
  for (const [key, value] of Object.entries(patch)) {
    if (key === "on") {
      if (typeof value !== "boolean") return "sound.on must be a boolean";
      sound.on = value;
    } else if (key === "id") {
      const id = noticeSoundIdOf(value);
      if (!id) return `sound.id must be one of: ${[...NOTICE_SOUND_IDS, OWN_SOUND_ID].join(", ")}`;
      sound.id = id;
    } else if (key === "volume") {
      if (!wholeIn(value, 0, 100)) return "sound.volume must be a whole number from 0 to 100";
      sound.volume = value;
    } else if (key === "repeat") {
      if (!wholeIn(value, 1, NOTICE_REPEAT_MAX)) return `sound.repeat must be a whole number from 1 to ${NOTICE_REPEAT_MAX}`;
      sound.repeat = value;
    } else if (key === "quietHours") {
      const quiet = value === null ? null : parseQuietHours(value);
      if (value !== null && !quiet) return "sound.quietHours must be null or { from: \"22:00\", to: \"08:00\", tz? }";
      sound.quietHours = quiet;
    } else if (key === "againMin") {
      if (type !== "decide") return "sound.againMin is for decide only";
      if (value !== null && againMinOf(value) === null) return `sound.againMin must be null or one of: ${DECIDE_AGAIN_MINUTES.join(", ")}`;
      sound.againMin = againMinOf(value);
    } else return `unknown field: sound.${key}`;
  }
  return null;
}

export function writeNoticePreference(db: Database, personId: string, type: NoticeType, p: NoticePreference): void {
  db.query(
    `INSERT OR REPLACE INTO notice_preferences
       (person_id, type, mac, phone, sound, sound_id, sound_volume, sound_repeat, quiet_from, quiet_to, quiet_tz, sound_again_min, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    personId, type, p.mac ? 1 : 0, p.phone ? 1 : 0, p.sound.on ? 1 : 0, p.sound.id, p.sound.volume, p.sound.repeat,
    p.sound.quietHours?.from ?? null, p.sound.quietHours?.to ?? null, p.sound.quietHours?.tz ?? null, p.sound.againMin, new Date().toISOString(),
  );
}
