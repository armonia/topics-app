/**
 * One announce, as each person hears it: the frame is the same for everybody,
 * `announce.route` is what THAT person's preferences say of it. Built per
 * person and not sent as a list: nobody receives the preferences of another.
 */
import type { Database } from "bun:sqlite";
import type { AttentionAnnounce } from "../../shared/attention";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { noticePersonOf, readNoticePreference } from "./preferences";
import { routeNotice } from "./routing";

/** Null when the frame announces nothing: it goes out as it is. */
export function announceForEachPerson(db: Database, frame: OutboundMessage): ((deviceId: string | null) => OutboundMessage) | null {
  const announce = frame.type === "attention:updated" ? (frame.announce as AttentionAnnounce | undefined) : undefined;
  const type = announce?.noticeType;
  if (!announce || !type) return null;
  const at = new Date();
  const byPerson = new Map<string, OutboundMessage>();
  return (deviceId) => {
    const personId = noticePersonOf(db, deviceId);
    let own = byPerson.get(personId);
    if (!own) {
      const { mac, phone, sound } = routeNotice({ type }, readNoticePreference(db, personId, type), at);
      own = { ...frame, announce: { ...announce, route: { mac, phone, sound } } } as OutboundMessage;
      byPerson.set(personId, own);
    }
    return own;
  };
}
