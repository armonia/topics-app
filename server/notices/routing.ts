/**
 * THE ONE DECISION of whether a notice leaves and where it goes. Every banner,
 * push and sound of the server asks here (`attention/store.ts` for the facts,
 * `push-service.ts` for each device, `person-announce.ts` for each window).
 *
 * What only a device knows stays on it and can only take away: the general
 * switch, the sound switch, "also on the open chat", Do Not Disturb.
 */
import { DEFAULT_NOTICE_SOUND, type DecideAgainMinutes, type NoticeRoute, type NoticeSound, type NoticeType } from "../../shared/notice-routing";
import { isQuietNow, type QuietHours } from "../schedule/deliver/settings";

export interface NoticePreference {
  mac: boolean;
  phone: boolean;
  /** `againMin`: «decide» only, the minutes before an unanswered question rings again (`decide-reminder.ts`). */
  sound: NoticeSound & { on: boolean; quietHours: QuietHours | null; againMin: DecideAgainMinutes | null };
}

/** How notices went before the preferences existed: everywhere, with the one tone. */
export const DEFAULT_NOTICE_PREFERENCE: NoticePreference = {
  mac: true,
  phone: true,
  sound: { ...DEFAULT_NOTICE_SOUND, on: true, quietHours: null, againMin: null },
};

interface NoticeFacts {
  type: NoticeType;
  /** Muted chat, muted project, archived. The bell keeps its row. */
  silenced?: boolean;
  /** The person has it in front: the windows hear of it, the push does not leave. */
  bornSeen?: boolean;
}

interface NoticeDecision extends NoticeRoute {
  /** The windows are told (each one may still stay quiet by its own switches). */
  announce: boolean;
  /** A push leaves, to the devices of the channels above. */
  push: boolean;
}

export function routeNotice(facts: NoticeFacts, preference: NoticePreference = DEFAULT_NOTICE_PREFERENCE, at: Date = new Date()): NoticeDecision {
  if (facts.silenced) return { announce: false, push: false, mac: false, phone: false, sound: null };
  const { on, quietHours, id, volume, repeat } = preference.sound;
  return {
    announce: true,
    push: !facts.bornSeen,
    mac: preference.mac,
    phone: preference.phone,
    // The quiet hours stop the sound alone: the notice still arrives.
    sound: on && !isQuietNow(quietHours, at) ? { id, volume, repeat } : null,
  };
}
