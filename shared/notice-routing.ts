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

/** One generated tone: a glide between two frequencies, in Hz and seconds. */
interface NoticeTone { from: number; to: number; glide: number; length: number }

/** The sounds one can pick. `classic` is the tone Topics always had. */
export const NOTICE_SOUNDS = {
  classic: { from: 880, to: 523, glide: 0.18, length: 0.22 },
  rise: { from: 523, to: 880, glide: 0.18, length: 0.22 },
  low: { from: 330, to: 262, glide: 0.24, length: 0.3 },
} as const satisfies Record<string, NoticeTone>;
export type NoticeSoundId = keyof typeof NOTICE_SOUNDS;

export interface NoticeSound {
  id: NoticeSoundId;
  /** 0 to 100; 50 is as loud as the tone always was. */
  volume: number;
  /** How many times it plays, 1 to `NOTICE_REPEAT_MAX`. */
  repeat: number;
}

export const NOTICE_REPEAT_MAX = 5;
export const DEFAULT_NOTICE_SOUND: NoticeSound = { id: "classic", volume: 50, repeat: 1 };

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
