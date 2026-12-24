/** Shared setup of the agent tests: a database with the schedule migrations, an engine on a fake clock, a fake chat door. */
import type { Database } from "bun:sqlite";
import { createAgentAction, scheduledJobClientMessageId, type AgentChatDoor } from "./agent-action";
import { createScheduleEngine } from "./engine";
import { insertJob, migratedDb, runsOf } from "./command-test-support";

export interface FakeTurn { open: boolean; text: string | null; resentAs?: string; cut?: boolean }

/** A chat door with nothing real behind it: the test says when a turn opens, closes, and what it answered. */
export function fakeChatDoor() {
  const chats = new Map<string, Map<string, FakeTurn>>(); // sessionKey -> clientMessageId -> turn
  const archived = new Set<string>();
  const stopped: string[] = [];
  const openQuestions = new Set<string>();
  const sent: Array<{ sessionKey: string; clientMessageId: string; prompt: string; model?: string }> = [];
  let nextSession = 0;
  let busyOnce = false;
  let failing = 0;

  const door: AgentChatDoor = {
    route(req) {
      if (failing > 0) { failing -= 1; return Promise.reject(new Error("network down")) as never; }
      return req.json().then((body: { sessionKey: string; clientMessageId: string; messages: Array<{ content: string }>; model?: string }) => {
        const turns = chats.get(body.sessionKey) ?? new Map();
        chats.set(body.sessionKey, turns);
        if (turns.has(body.clientMessageId)) {
          return new Response(JSON.stringify({ error: "message already accepted", code: "duplicate_message" }), { status: 409 });
        }
        if (busyOnce) {
          busyOnce = false;
          return new Response(JSON.stringify({ error: "a response is already streaming for this session", code: "stream_in_flight" }), { status: 409 });
        }
        sent.push({ sessionKey: body.sessionKey, clientMessageId: body.clientMessageId, prompt: body.messages.at(-1)?.content ?? "", model: body.model });
        turns.set(body.clientMessageId, { open: true, text: null });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as never;
    },
    createChat(job) {
      const sessionKey = `s-${job.id}-${++nextSession}`;
      chats.set(sessionKey, new Map());
      return sessionKey;
    },
    tooLoose: () => false,
    turnOpen(sessionKey) {
      for (const turn of chats.get(sessionKey)?.values() ?? []) if (turn.open) return true;
      return false;
    },
    sent(sessionKey, clientMessageId) {
      return chats.get(sessionKey)?.has(clientMessageId) ?? false;
    },
    finalText(sessionKey, clientMessageId) {
      const turns = chats.get(sessionKey);
      let turn = turns?.get(clientMessageId);
      if (!turn) return undefined;
      // Follow a boot resume's copy forward to its terminal turn.
      while (turn?.resentAs) turn = turns?.get(turn.resentAs);
      if (!turn || turn.open) return undefined;
      return turn.text;
    },
    hasOpenQuestions(sessionKey) {
      return openQuestions.has(sessionKey);
    },
    archiveChat(sessionKey) {
      archived.add(sessionKey);
    },
    wasCut(sessionKey, clientMessageId) {
      return chats.get(sessionKey)?.get(clientMessageId)?.cut === true;
    },
    stopTurn(sessionKey) {
      stopped.push(sessionKey);
      for (const turn of chats.get(sessionKey)?.values() ?? []) if (turn.open) { turn.open = false; turn.text = null; }
    },
  };

  return {
    door, sent, archived, openQuestions, stopped,
    /** The very next sends fail as a network fault would: the route throws. */
    failSends(count: number) { failing = count; },
    /** The test ends the turn under this key, with this final text. */
    answer(sessionKey: string, clientMessageId: string, text: string) {
      const turn = chats.get(sessionKey)?.get(clientMessageId);
      if (turn) { turn.open = false; turn.text = text; }
    },
    /** A boot resume writes a fresh copy of the row under a NEW key: the original's turn is the one an outage cut. */
    resumeCopy(sessionKey: string, clientMessageId: string, copyKey: string) {
      const turns = chats.get(sessionKey)!;
      const original = turns.get(clientMessageId)!;
      original.open = false;
      original.resentAs = copyKey;
      turns.set(copyKey, { open: true, text: null });
    },
    /** The turn closed (an outage cut it) with nothing readable left behind. */
    cutWithNoOutcome(sessionKey: string, clientMessageId: string) {
      const turn = chats.get(sessionKey)?.get(clientMessageId);
      if (turn) { turn.open = false; turn.text = null; turn.cut = true; }
    },
    /** The very next send on this door answers 409 `stream_in_flight` instead of going through. */
    makeNextSendBusy() { busyOnce = true; },
  };
}

export function buildAgentEngine(db: Database, chat: AgentChatDoor, clock: { now: Date }, extra: { provider?: () => string; projectPaused?: Parameters<typeof createAgentAction>[2]["projectPaused"] } = {}) {
  const door = { closeIfOpen: (...args: Parameters<ReturnType<typeof createScheduleEngine>["closeIfOpen"]>) => engine.closeIfOpen(...args) };
  const action = createAgentAction(db, door, { chat, now: () => clock.now, ...extra });
  const engine = createScheduleEngine(db, { executors: { agent: action.executor }, now: () => clock.now });
  return { engine, action };
}

export function addAgentJob(db: Database, clock: { now: Date }, id: string, patch: { schedule?: unknown; action?: Record<string, unknown>; policy?: unknown; nextRunAt?: string } = {}) {
  insertJob(db, clock, id, { kind: "agent", prompt: "Do the thing.", chatMode: "fresh", ...patch.action }, patch);
}

export { migratedDb, runsOf, scheduledJobClientMessageId };
