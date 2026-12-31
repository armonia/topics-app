/**
 * «Send a test»: a notice that really goes to the channels chosen for a type,
 * with what each one answered.
 *
 * The phone's answer is the push service's. The Mac's comes from the window
 * that drew the banner: only it knows the system's permission. It is the first
 * answer that counts, since the windows of one Mac draw one banner.
 */
import type { Database } from "bun:sqlite";
import type { NoticeDeviceChannel, NoticeTestOutcome, NoticeType } from "../../shared/notice-routing";
import type { OutboundMessage } from "../../shared/ws-outbound";
import type { DeliverySummary } from "../push-delivery";
import type { NoticeAudience, OutgoingPushPayload } from "../push-service";
import { readNoticePreference } from "./preferences";
import { routeNotice } from "./routing";

const ANSWER_WAIT_MS = 4_000;
const WINDOW_MS = 60_000;
/** One round of the five types, and one more. */
const TESTS_PER_WINDOW = 6;

export interface NoticeTestResult { mac: NoticeTestOutcome; phone: NoticeTestOutcome; sound: NoticeTestOutcome }
interface WindowAnswer { banner: NoticeTestOutcome; sound: NoticeTestOutcome }

const WINDOW_OUTCOMES: readonly unknown[] = ["delivered", "denied", "failed", "off", "do_not_disturb"] satisfies NoticeTestOutcome[];
const isWindowOutcome = (v: unknown): v is NoticeTestOutcome => WINDOW_OUTCOMES.includes(v);

export interface NoticeTesterDeps {
  db: Database;
  /** To every window of the person; how many it reached. */
  sendToPerson: (personId: string, message: OutboundMessage) => number;
  sendNotice: (type: NoticeType, payload: OutgoingPushPayload, to: NoticeAudience) => Promise<DeliverySummary>;
  now?: () => number;
  answerWaitMs?: number;
}

function pushOutcome(s: DeliverySummary): NoticeTestOutcome {
  if (s.delivered > 0) return "delivered";
  return s.failed > 0 ? "failed" : "no_device";
}

export function createNoticeTester(deps: NoticeTesterDeps) {
  const now = deps.now ?? Date.now;
  const waiting = new Map<string, { personId: string; settle: (a: WindowAnswer | null) => void }>();
  const recent = new Map<string, number[]>();

  /** Milliseconds to wait before the next one, 0 when it may leave (and it is counted). */
  function take(personId: string): number {
    const at = now();
    const kept = (recent.get(personId) ?? []).filter((t) => at - t < WINDOW_MS);
    const wait = kept.length >= TESTS_PER_WINDOW ? WINDOW_MS - (at - kept[0]) : 0;
    if (wait === 0) kept.push(at);
    recent.set(personId, kept);
    return wait;
  }

  function askWindows(personId: string, frame: Record<string, unknown>): Promise<WindowAnswer | null> {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const settle = (answer: WindowAnswer | null) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(answer);
      };
      const timer = setTimeout(() => settle(null), deps.answerWaitMs ?? ANSWER_WAIT_MS);
      waiting.set(id, { personId, settle });
      if (deps.sendToPerson(personId, { type: "notice:test", id, ...frame } as OutboundMessage) === 0) settle(null);
    });
  }

  return {
    /** `only`: the one channel to try. The other answers `off`, and nothing leaves for it. */
    async send(personId: string, type: NoticeType, only?: NoticeDeviceChannel): Promise<NoticeTestResult | { retryAfterMs: number }> {
      const retryAfterMs = take(personId);
      if (retryAfterMs > 0) return { retryAfterMs };
      const preference = readNoticePreference(deps.db, personId, type);
      const chosen = routeNotice({ type }, preference, new Date(now()));
      const route = { ...chosen, mac: chosen.mac && only !== "phone", phone: chosen.phone && only !== "mac" };
      const title = "Avviso di prova"; // allow-italian: push text, product default language
      const body = "Se lo leggi, questo canale funziona."; // allow-italian: push text, product default language
      const push = (channel: "mac" | "phone") =>
        deps.sendNotice(type, { title, body, tag: "notice-test", url: "/" }, { personId, channel }).then(pushOutcome, (): NoticeTestOutcome => "failed");
      const [phone, macPush, window] = await Promise.all([
        route.phone ? push("phone") : "off" as const,
        route.mac ? push("mac") : "off" as const,
        route.mac ? askWindows(personId, { title, body, sound: route.sound }) : null,
      ]);
      const mac = macPush === "delivered" ? macPush : window?.banner ?? macPush;
      const unheard: NoticeTestOutcome = !route.mac || !preference.sound.on ? "off" : "quiet";
      return { mac, phone, sound: route.mac && route.sound ? window?.sound ?? "no_device" : unheard };
    },

    /** A window's answer. False when nobody is waiting for it, or it is another person's test. */
    answer(personId: string, id: string, banner: unknown, sound: unknown): boolean {
      const pending = waiting.get(id);
      if (!pending || pending.personId !== personId || !isWindowOutcome(banner) || !isWindowOutcome(sound)) return false;
      pending.settle({ banner, sound });
      return true;
    },
  };
}
