/**
 * WHAT THE RESUME SWEEP TELLS THE OPEN WINDOWS, ON THE REAL SERVER.
 *
 * Two outcomes of a sweep start no turn, so nothing but the sweep's own frame
 * can reach a window that already holds the chat:
 *
 * - past the resend ceiling it writes "Ripresa automatica sospesa" and stops:
 *   without a frame, a window went on showing the chat without its last word
 *   until a reload (card 09d3b815);
 * - a resend the chat route refuses (503 `provider_unavailable`, a topic pinned
 *   to a provider that is not connected) leaves a trace on a row the windows
 *   already hold: they have to be told to read it again, past their history
 *   dedup (card edf3c4db).
 *
 * The real `server.ts`, two sockets standing for two windows, and the sweep
 * woken the way production wakes it: a stale stream on another chat is closed
 * by the stale tick (its silence threshold cut to 1 s), and the close nudges
 * the sweep 20 s later. One nudge decides both chats. What a window does with
 * the frames is tested on its hooks: `useChat.sweepNotice.test.ts`,
 * `usePanelLifecycle.threadChanged.test.ts`, `useChatThreadChanged.test.ts`.
 *
 * @covers RESUME-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { slackMs } from "../helpers/time-slack";
import { spawnRealServer, testTmpDir, type RealServer } from "./helpers";

const CAPPED = "Ripresa automatica sospesa";
/** The boot's own restart notice (`RESTART_INTERRUPTED_MARKER`), which the resume recognises. */
const NOTICE = "⚠️ Turno interrotto da un riavvio del server. Il messaggio che hai inviato e' ancora qui: premi Riprova per inviarlo di nuovo.";
/** How often the database is read for the trace: the write is at most this much before it is seen. */
const POLL_MS = 100;

type Block = { kind: string };
type Row = { id: string; role: string; content: string; blocks?: Block[] };
type Frame = { type: string; at: number; sessionKey?: string; messageId?: string; content?: string; blocks?: Block[]; threadChanged?: boolean; topic?: { id: string; sessionKey?: string } };

let server: RealServer;
const sockets: WebSocket[] = [];

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${server.baseUrl}${path}`, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.ok, `${path} answered ${res.status}`).toBe(true);
  return (await res.json()) as T;
}

/** A window on the app socket: every frame it was sent, stamped on arrival. */
async function openWindow(): Promise<Frame[]> {
  const frames: Frame[] = [];
  const ws = new WebSocket(`${server.baseUrl.replace("http", "ws")}/ws`);
  sockets.push(ws);
  ws.addEventListener("message", (e) => { frames.push({ ...(JSON.parse(String(e.data)) as Frame), at: Date.now() }); });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("the socket did not open")), { once: true });
  });
  return frames;
}

async function createChat(name: string, provider?: string): Promise<{ id: string; sessionKey: string }> {
  const { id } = await api<{ id: string }>("/api/topics", { name, ...(provider ? { provider } : {}) });
  const { topics } = await api<{ topics: Record<string, { id: string; sessionKey: string }> }>("/api/topics");
  return { id, sessionKey: Object.values(topics).find((t) => t.id === id)!.sessionKey };
}

const writeRow = (topicId: string, role: "user" | "assistant", content: string, blocks?: unknown[]) =>
  api(`/api/test/topics/${topicId}/session-row`, { role, content, ...(blocks ? { blocks } : {}) });

const rowsOf = async (topicId: string) => (await api<{ messages: Row[] }>(`/api/topics/${topicId}/messages?limit=10`)).messages;

/** Polls until `read` answers something; `undefined` once `ms` have passed. */
async function seen<T>(read: () => Promise<T | undefined> | T | undefined, ms: number): Promise<T | undefined> {
  const deadline = Date.now() + slackMs(ms);
  for (;;) {
    const got = await read();
    if (got !== undefined || Date.now() > deadline) return got;
    await Bun.sleep(POLL_MS);
  }
}

/** The same, for a step the test cannot go on without: fails saying what never happened. */
async function until<T>(what: string, read: () => Promise<T | undefined> | T | undefined, ms: number): Promise<T> {
  const got = await seen(read, ms);
  if (got === undefined) throw new Error(`never happened: ${what}`);
  return got;
}

beforeAll(async () => {
  server = await spawnRealServer(testTmpDir("resume-sweep-frames"), { TOPICS_E2E: "1" });
}, 90_000);

afterAll(async () => {
  for (const ws of sockets) ws.close();
  await server?.stop();
}, 30_000);

describe("a resume sweep that starts no turn", () => {
  test("every open window gets the capped notice, and is told to read a refused resend again", async () => {
    // A spent usage window holds every sweep, in silence.
    await api("/api/test/plan-usage", { clear: true });
    const capped = await createChat("Capped live");
    const refused = await createChat("Refused resume", "absent-provider");
    const stale = await createChat("Stale nudge");
    const windows = [["A", await openWindow()], ["B", await openWindow()]] as const;

    // A turn the watchdog cut on its fourth resend: the chain is spent.
    await writeRow(capped.id, "user", "misura la catena");
    await writeRow(capped.id, "assistant", "", [
      { kind: "ripreso", attempt: 4 },
      { kind: "text", text: "stavo misurando" },
      { kind: "error", text: "Turno interrotto: il processo dell'agente non dava più segni di vita e la risposta è stata chiusa.", cause: "watchdog" },
    ]);
    // A restart notice already on screen, on a chat whose route will refuse the resend.
    await writeRow(refused.id, "user", "misura la ripresa");
    await writeRow(refused.id, "assistant", NOTICE, [{ kind: "error", text: NOTICE }]);
    const noticeId = (await rowsOf(refused.id)).at(-1)!.id;

    // The wake-up: a stream on another chat that the stale tick closes.
    await api("/api/test/stale-stream-clock", { timeoutMs: 1_000, tickMs: 1_000 });
    await api("/api/test/streams/partial", { sessionKey: stale.sessionKey });

    const tracedAt = await until("the sweep traces the notice and its resend is refused", async () => {
      const last = (await rowsOf(refused.id)).at(-1);
      return last?.id === noticeId && last.blocks?.some((b) => b.kind === "ripreso") ? Date.now() : undefined;
    }, 40_000);
    const cap = await until("the sweep writes the capped notice", async () => (await rowsOf(capped.id)).find((r) => r.content.includes(CAPPED)), 10_000);

    for (const [name, frames] of windows) {
      const told = await seen(() => frames.find((f) => f.type === "topic:updated" && f.threadChanged === true && f.topic?.id === refused.id), 5_000);
      expect(told, `window ${name} is told the refused chat changed`).toBeDefined();
      // With the session key: the open pane reconciles by it, and drops a frame without one.
      expect(told!.topic?.sessionKey).toBe(refused.sessionKey);
      // The window then waits 400 ms of debounce and reads: under 1 s from the write in all.
      expect(told!.at - tracedAt, `window ${name} is told at once`).toBeLessThanOrEqual(slackMs(500));

      const heard = await seen(() => frames.find((f) => f.type === "message:new" && f.sessionKey === capped.sessionKey), 5_000);
      expect(heard, `window ${name} gets the capped notice`).toBeDefined();
      const notices = frames.filter((f) => f.type === "message:new" && f.sessionKey === capped.sessionKey);
      expect(notices, `window ${name} gets it once`).toHaveLength(1);
      expect(notices[0]).toMatchObject({ messageId: cap.id, content: cap.content, blocks: cap.blocks });
    }

    // What that read, or a reload, gets back: the same notice, traced, still the chat's last word.
    const last = (await rowsOf(refused.id)).at(-1)!;
    expect(last.id).toBe(noticeId);
    expect(last.blocks?.map((b) => b.kind)).toEqual(["error", "ripreso"]);
  }, 90_000);
});
