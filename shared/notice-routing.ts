/**
 * WHERE A NOTICE GOES: the words server and client share.
 *
 * The five types are the bell's own groups (`client/src/lib/bellGroups.ts`
 * reads them from here), so a notice has one classification
 * (`noticeTypeOfSubject` names the one exception). The bell always
 * lists everything; a preference only decides the banner on the Mac, the push
 * to the phone and the sound. The decision itself is the server's
 * (`server/notices/routing.ts`).
 */
import { JOB_SUBJECT_PREFIX, type AttentionState } from "./attention";

/** In the order the person reads them on the bell. */
export const NOTICE_TYPES = ["decide", "broken", "quota", "look", "finished"] as const;
export type NoticeType = (typeof NOTICE_TYPES)[number];

export function isNoticeType(v: unknown): v is NoticeType {
  return typeof v === "string" && (NOTICE_TYPES as readonly string[]).includes(v);
}

/**
 * The type of an attention subject: what waits is to decide, a failed scheduled job is broken, the rest finished.
 * `failed`: its turn ended in an error, so the notice is broken too, or turning «finished» off would hide it. The
 * bell does not pass it: there a chat that failed keeps its row among the finished, with its own mark.
 */
export function noticeTypeOfSubject(subject: string, state: AttentionState, failed = false): NoticeType {
  if (failed) return "broken";
  if (state === "needs-you") return "decide";
  return subject.startsWith(JOB_SUBJECT_PREFIX) ? "broken" : "finished";
}

/** The channels a device can be. The sound is the Mac's: the phone decides its own. */
export type NoticeDeviceChannel = "mac" | "phone";

/**
 * Computers are the «Mac» channel, everything else the phone. An unknown
 * device is a phone, so it stays reachable. An iPad that calls itself
 * Macintosh lands on «Mac»: nothing in its user agent says otherwise.
 */
export function noticeChannelOfDevice(userAgent: string | null | undefined): NoticeDeviceChannel {
  const ua = userAgent ?? "";
  // An iPhone says "like Mac OS X" and an Android says "Linux": phones first.
  if (/iPhone|iPad|iPod|Android/i.test(ua)) return "phone";
  return /\bMac|Windows|CrOS|Linux/i.test(ua) ? "mac" : "phone";
}

/** The sounds one can pick, in the order they are offered. The client generates them; `classic` is the tone Topics always had. */
export const NOTICE_SOUND_IDS = ["glow", "drop", "wood", "chime", "string", "breath", "beacon", "steps", "classic"] as const;
type GeneratedSoundId = (typeof NOTICE_SOUND_IDS)[number];
/** The person's own file. */
export const OWN_SOUND_ID = "own";
export type NoticeSoundId = GeneratedSoundId | typeof OWN_SOUND_ID;

/** The two sounds that left, and the ones nearest to them: a choice made before keeps working. */
const RETIRED_SOUNDS: Record<string, GeneratedSoundId> = { rise: "chime", low: "beacon" };

/** The sound a stored or received name stands for; null when nobody knows it. */
export function noticeSoundIdOf(v: unknown): NoticeSoundId | null {
  if (typeof v !== "string") return null;
  if (v === OWN_SOUND_ID || (NOTICE_SOUND_IDS as readonly string[]).includes(v)) return v as NoticeSoundId;
  return Object.hasOwn(RETIRED_SOUNDS, v) ? RETIRED_SOUNDS[v] : null;
}

/** An own sound travels in ONE shape, whatever file it came from: 16-bit mono WAV at this rate, no longer than this. */
export const NOTICE_SAMPLE_RATE = 44_100;
export const OWN_SOUND_MAX_S = 5;
export const OWN_SOUND_NAME_MAX = 80;
export const WAV_HEADER_BYTES = 44;

export interface NoticeSound {
  id: NoticeSoundId;
  /** 0 to 100; 50 is as loud as the tone always was. */
  volume: number;
  /** How many times it plays, 1 to `NOTICE_REPEAT_MAX`. */
  repeat: number;
}

export const NOTICE_REPEAT_MAX = 5;

/** How often an unanswered «decide» may ring again, in minutes. Off unless chosen. */
export const DECIDE_AGAIN_MINUTES = [2, 5, 15] as const;
export type DecideAgainMinutes = (typeof DECIDE_AGAIN_MINUTES)[number];
export const DEFAULT_NOTICE_SOUND: NoticeSound = { id: "classic", volume: 50, repeat: 1 };
/** How a type of notice goes when nobody chose: everywhere, with the one tone, at any hour. */
export const DEFAULT_NOTICE_CHOICE = { mac: true, phone: true, sound: { ...DEFAULT_NOTICE_SOUND, on: true, quietHours: null, againMin: null } };

/** What the person's preferences say of one announce, as it travels to that person's windows. */
export interface NoticeRoute {
  mac: boolean;
  phone: boolean;
  /** Null: no sound (not wanted, or inside its quiet hours). */
  sound: NoticeSound | null;
}

/**
 * What a channel says of a test notice. `off`: not chosen for this type, or
 * switched off on that device. `quiet`: inside the sound's quiet hours.
 */
export type NoticeTestOutcome = "delivered" | "denied" | "no_device" | "failed" | "off" | "quiet" | "do_not_disturb";
