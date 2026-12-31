/**
 * The messages that do not get a turn of their own right away, moved out of
 * `createChatRouter` (server/routes/chat.ts) as they were: a message steered
 * into the running turn (`lib/turn-steer.ts`), one that turn did not take and
 * is sent again, and a turn the project pause held. All three come back through
 * the chat route itself, which is why the router hands itself in.
 */
import { userRowMarks } from "../lib/user-row-marks";
import { keyTakenBy, rowStoredUnderKey } from "../lib/client-message-key";
import { attendedBySteer, steeredMark } from "../lib/chat-turn-origin";
import { noteSteerFailed, noteSteerMessage, offerSteer, setSteerSink, steerState, takesSteer, waitingCarried, waitingInLine, type SteerItem, type SteerMeta } from "../lib/turn-steer";
import { bindWire, claimWired, getWaiting, holdForStop, joinLine, leaveLine, releaseLine, renameWaiting, restoreLine, settleLine, storedLine, wasHandedBack } from "../lib/waiting-messages";
import { internalRequest, isInternalRequest } from "../lib/abort-cause";
import { onTurnEnded } from "../lib/turn-ended";
import { getActiveGoal } from "../services/goals";
import { autoreDaIdentita } from "../lib/message-author";
import { declareSender, type DeclaredSender } from "../lib/message-route";
import type { MessageRoute } from "../../shared/types";
import type { IdempotencyCache } from "../lib/idempotency-cache";
import { chatTakesTurns } from "../lib/wake-adoption";
import { chatLane, freeChatLane } from "../lib/chat-lane";
import { automation, projectIdOfTopic, turnGate } from "../services/turn-gate";
import { isGlobalOrchestratorTopic } from "../services/global-orchestrator-session";
import { listHeld } from "./chat-waiting";
import type { AppContext, RouteHandler, Topic } from "../types";

/** A held turn meets a chat that is still answering: looked at again at its turn's end, or after this long. */
const HELD_CHAT_RETRY_MS = 5_000;
/** After this many tries nobody could take, the next ones are spaced `HELD_SLOW` times further apart. */
const HELD_FAILURES = 12;
const HELD_SLOW = 12;

export interface ChatSteeringDeps {
  ctx: AppContext;
  /** The route's own cache of the message keys already taken. */
  takenKeys: IdempotencyCache;
  bumpTopicActivity: (topic: Topic) => void;
  /** The chat route: a message sent on someone's behalf goes through it again. */
  route: RouteHandler;
  /** Shortened by a test, which cannot wait a minute for the engine to come back. */
  retryMs?: number;
}

export function createChatSteering({ ctx, takenKeys, bumpTopicActivity, route, retryMs = HELD_CHAT_RETRY_MS }: ChatSteeringDeps) {
  const { broadcastToAll, json, appendLocalMessage, isStreaming } = ctx;

  /**
   * The author of a message this route sends on someone else's behalf (a
   * steered message the turn did not take): the request is a new object, so
   * the sender's identity, which the gate pinned to the original one, is
   * carried here instead.
   */
  const replayAuthors = new WeakMap<Request, SteerMeta["author"]>();
  const trustedRecallReplays = new WeakSet<Request>();
  /** A message already in line, sent again by its owner: not a second copy of itself. */
  const waitingReplays = new WeakSet<Request>();
  /** The author a trusted caller declared with `sender` (a channel message), resolved once per request. */
  const senderAuthors = new WeakMap<Request, SteerMeta["author"]>();
  const authorFor = (req: Request) => replayAuthors.has(req)
    ? replayAuthors.get(req) ?? undefined
    : senderAuthors.get(req) ?? autoreDaIdentita(ctx.db as never, ctx.requestIdentity?.(req) ?? null);
  /** A steered message still waiting for the turn, by its idempotency slot: a resend under the same key gets the same answer, not a second copy. */
  const pendingSteerBySlot = new Map<string, string>();

  /** Every steered row carries a key: the sender's, or the steer's own id, so writing it twice (a journal replayed after a restart) stores it once. */
  const steerKey = (item: SteerItem) => item.meta.key ?? item.id;
  /** What a steered message's own turn needs from its first request, if the running turn never reads it: who sent it and how to run it. */
  const replayFieldsOf = (body: Record<string, unknown>, sentByAgent: boolean, recallTrusted = false, byPerson = false): Record<string, unknown> => ({
    ...(byPerson ? { byPerson: true } : {}),
    ...(recallTrusted && body.recall && typeof body.recall === "object" ? { recall: body.recall, recallTrusted: true } : {}),
    ...(sentByAgent ? { fromAgent: true } : {}),
    ...(typeof body.model === "string" && body.model.trim() ? { model: body.model } : {}),
    ...(typeof body.provider === "string" && body.provider.trim() ? { provider: body.provider } : {}),
    ...(body.fastMode === true ? { fastMode: true } : {}),
    ...(body.handedOver === true ? { handedOver: true } : {}),
  });

  setSteerSink({
    taken(sessionKey, item) {
      const key = steerKey(item);
      pendingSteerBySlot.delete(`${sessionKey} ${key}`);
      let stored: ReturnType<typeof appendLocalMessage>;
      try {
        const marks = [
          // Never the marks of an equal row before it: words steered in are new, whoever wrote the others.
          ...(userRowMarks({ dispatched: item.meta.dispatched, commentIds: item.meta.dispatchedFor, byPerson: item.meta.replay?.byPerson === true }) ?? []),
          // Read by the turn of `into`, though written after its row: the
          // resume sweep and the rebuilt history read this mark (CHAT-QUEUE-08).
          steeredMark(item.meta),
        ];
        stored = appendLocalMessage(sessionKey, "user", item.text, item.meta.author ?? undefined, marks, key);
      } catch (err) {
        const taken = keyTakenBy(err, ctx.db, sessionKey, key);
        if (taken) {
          leaveLine(sessionKey, key);
          noteSteerMessage(sessionKey, item.id, taken);
        } else console.warn(`[steer] ${sessionKey} ${item.id}: taken by the turn, row not written: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      // The row is its copy now.
      leaveLine(sessionKey, key);
      takenKeys.remember(`${sessionKey} ${key}`, stored.id);
      noteSteerMessage(sessionKey, item.id, stored.id);
      attendedBySteer(ctx.activeStreams.get(sessionKey), item.meta);
      const topic = ctx.getTopicBySessionKey(sessionKey);
      if (topic) {
        broadcastToAll({
          type: "message:new", topicId: topic.id, sessionKey, role: "user",
          messageId: stored.id, content: item.text, preview: item.text.slice(0, 100),
          ...(stored.blocks?.length ? { blocks: stored.blocks } : {}),
          // The sender's window matches its own bubble by this key, as for any message.
          ...(item.meta.key ? { clientMessageId: item.meta.key } : {}),
        });
        bumpTopicActivity(topic);
      }
    },
    returned(sessionKey, item) {
      pendingSteerBySlot.delete(`${sessionKey} ${steerKey(item)}`);
      // The turn that held it is over: it waits again.
      releaseLine(sessionKey, steerKey(item));
      replayReturnedSteer(sessionKey, item);
    },
    held(sessionKey, item) {
      pendingSteerBySlot.delete(`${sessionKey} ${steerKey(item)}`);
      holdForStop(sessionKey, steerKey(item));
    },
    written(sessionKey, item, uuid) {
      bindWire(sessionKey, steerKey(item), { uuid, meta: item.meta });
    },
    claim(sessionKey) {
      return claimWired(sessionKey).map((w) => ({ uuid: w.wire!.uuid, item: { id: w.id, text: w.text, meta: w.wire!.meta as SteerMeta } }));
    },
  });

  /**
   * A message that joins the turn running on its session instead of waiting
   * for its end (`lib/turn-steer.ts`). Null when the turn there takes no
   * messages (not a native turn, or one adopted after a restart): the caller
   * answers the usual 409.
   *
   * The row is written when the loop TAKES the message (`steerSink.taken`),
   * not now: until then the model has not read it.
   */
  function steerIntoRunningTurn(
    req: Request,
    body: Record<string, unknown>,
    sessionKey: string,
    m: {
      key: string | null; slot: string | null; dispatched: boolean;
      dispatchedFor: string[]; liveMessageId?: string; sentByAgent: boolean; route?: MessageRoute; byPerson?: boolean;
      /** The text with what its mentions refer to, for this writer. */
      told: (words: string) => string;
      /** Writes the message in the chat's line; an answer when the disk did not take it. */
      line?: (id: string, key: string, text: string, volatile: boolean, taken: boolean) => Response | null;
    },
  ): Response | null {
    const messages = body.messages as Array<{ role?: unknown; content?: unknown }> | undefined;
    const last = Array.isArray(messages) ? messages[messages.length - 1] : undefined;
    const text = last?.role === "user" && typeof last.content === "string" ? last.content : "";
    // A slash command is a command to the route, not words for the model.
    if (!text.trim() || text.trim().startsWith("/")) return null;
    // Until the turn says it read it, the message is on disk and held by that
    // turn: a server killed meanwhile sends it at the next start.
    const key = m.key ?? (m.line ? `steer-${crypto.randomUUID()}` : null);
    const listed = key !== null && m.line !== undefined && !getWaiting(sessionKey, key);
    if (listed) {
      const failed = m.line!(key, key, text, false, true);
      if (failed) return failed;
    }
    const offered = offerSteer(sessionKey, text, {
      key,
      dispatched: m.dispatched,
      dispatchedFor: m.dispatchedFor,
      author: authorFor(req) ?? null,
      into: m.liveMessageId ?? null,
      replay: replayFieldsOf(body, m.sentByAgent, false, m.byPerson),
      route: m.route,
      prompt: m.told(text),
    });
    if (!offered) {
      if (listed) leaveLine(sessionKey, key);
      return null;
    }
    if (key !== null) {
      renameWaiting(sessionKey, key, offered.id);
      waitingInLine(sessionKey, offered.id);
    }
    if (m.slot) pendingSteerBySlot.set(m.slot, offered.id);
    console.log(`[HTTP] POST /api/chat 202 — steer ${offered.id} into the turn running on ${sessionKey}`);
    return json({ steered: true, steerId: offered.id, messageId: m.liveMessageId ?? null }, 202);
  }

  /** A message for a chat that is working: listed, and sent when the chat is free. */
  function queueUntilIdle(
    req: Request, body: Record<string, unknown>, sessionKey: string, words: string,
    m: {
      key: string | null; dispatched: boolean; dispatchedFor: string[]; sentByAgent: boolean; recallTrusted: boolean;
      sender: { route?: MessageRoute; byPerson?: boolean };
      join: (id: string, key: string, text: string) => Response | null;
    },
  ): Response {
    const fresh = `idle-${crypto.randomUUID()}`;
    const key = m.key ?? fresh;
    // Already listed (held, and now due): its sender asks about that id.
    const id = getWaiting(sessionKey, key)?.id ?? fresh;
    const failed = m.join(id, key, words);
    if (failed) return failed;
    replayReturnedSteer(sessionKey, {
      id, text: words,
      meta: {
        key, dispatched: m.dispatched, dispatchedFor: m.dispatchedFor, author: authorFor(req) ?? null, into: null,
        replay: replayFieldsOf(body, m.sentByAgent, m.recallTrusted || isInternalRequest(req), m.sender.byPerson), route: m.sender.route,
        // The server's own request keeps the marks of its row when sent again.
        restored: isInternalRequest(req),
      },
    });
    return json({ queued: true, steerId: id, code: "queued_until_idle" }, 202);
  }

  /**
   * What became of a steered message: `taken` (it joined the running turn),
   * `returned` (it went as a turn of its own), `pending`, or 404 when this
   * process does not know it (a restart). Without an id the question is whether
   * the running turn takes messages at all (CHAT-QUEUE-11).
   */
  function steerStatus(url: URL): Response {
    const sessionKey = url.searchParams.get("sessionKey") ?? "";
    const id = url.searchParams.get("id") ?? "";
    if (!id) return json({ accepting: takesSteer(sessionKey) });
    const state = steerState(sessionKey, id) ?? followedByKey(sessionKey, id);
    return state ? json(state) : json({ error: "unknown steer id", code: "steer_unknown" }, 404);
  }

  /**
   * A phone whose request was never answered asks by the message's own key, and
   * one that asks late asks of a Stop memory has forgotten (CHAT-QUEUE-12).
   */
  function followedByKey(sessionKey: string, id: string) {
    const listed = getWaiting(sessionKey, id);
    if (listed) return steerState(sessionKey, listed.id) ?? { state: listed.stopped ? "held" : "pending" };
    const row = rowStoredUnderKey(ctx.db, sessionKey, id);
    if (row) return { state: "taken", messageId: row };
    return wasHandedBack(sessionKey, id) ? { state: "held" } : null;
  }

  /** The end of the session's turn, or the retry delay when no end is announced. */
  function turnEndOrDelay(sessionKey: string, ms: number): Promise<void> {
    return new Promise((done) => {
      const finish = () => { off(); clearTimeout(timer); done(); };
      const off = onTurnEnded((sk) => { if (sk === sessionKey) finish(); });
      const timer = setTimeout(finish, ms);
      timer.unref?.();
    });
  }

  /** A turn is open on the chat: a stream, or one only the ledger knows. */
  const chatBusy = (sessionKey: string) => isStreaming(sessionKey) || (ctx.turnLedger?.isOpen(sessionKey) ?? false);

  /**
   * A held message that cannot be posted yet goes in the chat's line, so the
   * turn that opens first carries it with the others. Not
   * in a coordinator chat, whose turns take nobody along, nor while its project
   * is paused, where the person's turn must not carry it.
   */
  function listReleased(sessionKey: string, payload: string, sender?: DeclaredSender): void {
    if ((JSON.parse(payload) as { goalNudge?: unknown }).goalNudge) return;
    const topic = ctx.getTopicBySessionKey(sessionKey);
    if (topic) {
      if (isGlobalOrchestratorTopic(ctx.db, topic.id)) return;
      const projectId = projectIdOfTopic(ctx.db as never, topic.id);
      if (projectId && !turnGate(ctx.db as never, automation("agent-chat"), projectId).allowed) return;
    }
    try {
      listHeld({ sessionKey, payload, sender });
    } catch (err) {
      console.warn(`[chat] ${sessionKey}: a held message was not listed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The listed message is not going to ride: paused again, or answered for good. */
  function leaveReleased(sessionKey: string, payload: string): void {
    const key = (JSON.parse(payload) as { clientMessageId?: unknown }).clientMessageId;
    if (typeof key === "string") settleLine(sessionKey, key);
  }

  /** One try at a held turn: what its keeper does next. */
  type Tried = { over: "paused" | "done" } | { over: "busy" } | { over: "untaken"; why: string } | { over: "streaming"; body: ReadableStream<Uint8Array> };

  async function tryHeldChat(sessionKey: string, payload: string, sender: DeclaredSender | undefined, internal: boolean): Promise<Tried> {
    const url = new URL("http://localhost/api/chat");
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: queuedIfBusy(payload) };
    // The server's own wake is still the server's when it is sent again (`dropServerFields`).
    const held = internal ? internalRequest(url, init) : new Request(url, init);
    // The credential that named the sender does not travel with the parked body.
    if (sender) declareSender(held, sender);
    waitingReplays.add(held);
    let resp: Response | null;
    try {
      resp = await route(held, url, "/api/chat", "POST");
    } catch (err) {
      return { over: "untaken", why: `the chat route threw: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!resp) return { over: "done" };
    if (resp.status === 409) {
      const answer = (await resp.json().catch(() => null)) as { code?: unknown } | null;
      if (answer?.code === "topics_routing_incompatible") return { over: "untaken", why: "HTTP 409 topics_routing_incompatible" };
      // Busy, and not for the line. Any other 409 (already taken) is an answer.
      return { over: answer?.code === "stream_in_flight" ? "busy" : "done" };
    }
    if (resp.status >= 500) return { over: "untaken", why: `HTTP ${resp.status}` };
    if (!resp.ok) {
      console.warn(`[chat] held turn of ${sessionKey} refused on resume: HTTP ${resp.status}`);
      leaveReleased(sessionKey, payload);
      return { over: "done" };
    }
    // Parked once more, or in the chat's line: nothing to read.
    if (resp.status === 202) {
      const answer = (await resp.json().catch(() => null)) as { code?: unknown } | null;
      return { over: answer?.code === "project_paused" ? "paused" : "done" };
    }
    return resp.body ? { over: "streaming", body: resp.body } : { over: "done" };
  }

  /**
   * A turn the project pause or the machine ceiling held, sent again when it
   * may run. It goes through this same route (the gates ask again: a turn held
   * once more parks again). While the chat is busy it is listed in its line, so
   * the turn that opens first carries it with the others, and it is not posted
   * while a turn is open: the turn's end is the signal, the timer only looks again. One send
   * of the chat at a time. What cannot ride in another turn (a command, a goal
   * nudge) waits for the chat, however long it stays busy. What nobody can take
   * (a 5xx, no engine for its model) is tried again, slowly after a minute: the
   * keeper's copy stays all along.
   */
  async function resendHeldChat(sessionKey: string, payload: string, sender?: DeclaredSender, internal = false): Promise<"paused" | void> {
    let failures = 0;
    // Decided before the first wait, so held messages released together keep
    // their order: one goes, the others are listed behind it.
    let first = chatBusy(sessionKey) ? null : freeChatLane(sessionKey);
    if (!first) listReleased(sessionKey, payload, sender);
    for (;;) {
      if (goalNudgeIsStale(sessionKey, payload)) {
        console.log(`[chat] goal nudge of ${sessionKey} dropped: its goal is not running any more`);
        leaveReleased(sessionKey, payload);
        first?.();
        return;
      }
      if (chatBusy(sessionKey)) {
        first?.();
        first = null;
        listReleased(sessionKey, payload, sender);
        await turnEndOrDelay(sessionKey, retryMs);
        continue;
      }
      const done = first ?? await chatLane(sessionKey);
      first = null;
      let tried: Tried;
      try {
        // Asked again once it is this send's turn.
        if (chatBusy(sessionKey)) continue;
        tried = await tryHeldChat(sessionKey, payload, sender, internal);
      } finally {
        done();
      }
      if (tried.over === "busy") {
        failures = 0;
        listReleased(sessionKey, payload, sender);
        await turnEndOrDelay(sessionKey, retryMs);
        continue;
      }
      if (tried.over === "untaken") {
        if (failures === 0) console.warn(`[chat] held turn of ${sessionKey} not taken yet: ${tried.why}`);
        failures = Math.min(HELD_FAILURES, failures + 1);
        await turnEndOrDelay(sessionKey, failures === HELD_FAILURES ? retryMs * HELD_SLOW : retryMs);
        continue;
      }
      if (tried.over === "paused") {
        leaveReleased(sessionKey, payload);
        return "paused";
      }
      if (tried.over === "streaming") {
        const reader = tried.body.getReader();
        while (!(await reader.read()).done) { /* drain, so the turn runs to its end */ }
      }
      return;
    }
  }

  /**
   * A held message never steers (a steered one is kept in memory until the turn
   * reads it) and asks for the line instead of a refusal. A goal nudge does not:
   * whether it still holds is asked again before each try.
   */
  function queuedIfBusy(payload: string): string {
    const { steer: _, ...body } = JSON.parse(payload) as Record<string, unknown>;
    return JSON.stringify(body.goalNudge ? body : { ...body, deliverWhenIdle: true });
  }

  /** A goal nudge that waited: the person may have stopped or replaced the goal meanwhile. */
  function goalNudgeIsStale(sessionKey: string, payload: string): boolean {
    const body = JSON.parse(payload) as { goalNudge?: unknown; goalId?: unknown };
    if (!body.goalNudge || typeof body.goalId !== "string") return false;
    const topic = ctx.getTopicBySessionKey(sessionKey);
    const goal = topic ? getActiveGoal(ctx.db as never, topic.id) : null;
    return goal?.id !== body.goalId || goal.loopState !== "running";
  }

  /**
   * The ordinary turn of a steered message the running turn did not take.
   * Sent when the session is free: a turn end is the signal, as for the
   * answer relay, and a timer backs it up for a refusal no turn end follows.
   * Somebody else's turn getting in first (`stream_in_flight`) waits for the
   * next try; five other refusals give up and say so on the status.
   */
  function replayReturnedSteer(sessionKey: string, item: SteerItem): void {
    const key = steerKey(item);
    const payload = JSON.stringify({
      ...(item.meta.replay ?? {}),
      sessionKey, messages: [{ role: "user", content: item.text }], clientMessageId: key,
      ...(item.meta.dispatched ? { dispatched: true } : {}),
      ...(item.meta.dispatchedFor.length ? { dispatchedFor: item.meta.dispatchedFor } : {}),
    });
    // What the line keeps is the request as it arrived, with the marks of its row
    // and its sender: sent by itself it is the same message.
    const listed = getWaiting(sessionKey, key);
    const { recall: _, ...whole } = listed?.body ?? {};
    const sent = listed ? JSON.stringify({ ...whole, ...(JSON.parse(payload) as Record<string, unknown>) }) : payload;
    const listedSender = listed && Object.keys(listed.sender).length > 0 ? listed.sender as DeclaredSender : null;
    // In line until a turn has it: whoever opens one first takes it along.
    try {
      joinLine(sessionKey, {
        id: item.id, key, text: item.text, author: item.meta.author,
        sender: item.meta.route ? { route: item.meta.route } : {}, body: JSON.parse(payload) as Record<string, unknown>,
      });
    } catch (err) {
      // Whoever said 202 for it wrote it already; this try still sends it.
      console.warn(`[steer] ${sessionKey} ${item.id}: not written while it waits: ${err instanceof Error ? err.message : String(err)}`);
    }
    /** Read back from the store, and written to the CLI by the last server. */
    let wired = getWaiting(sessionKey, key)?.restored === true;
    let failures = 0;
    let unreachable = 0;
    let sending = false;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onTurnEnded((sk) => { if (sk === sessionKey) void attempt(); });
    const finish = () => { done = true; off(); if (timer) clearTimeout(timer); };
    const later = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void attempt(); }, ms);
      timer.unref?.();
    };
    /** `passing`: nobody could take it (a 5xx, no engine, a throw), which says nothing about the message. */
    const refused = (why: string, passing: boolean) => {
      console.warn(`[steer] ${sessionKey} ${item.id}: ${why}`);
      if (passing) {
        unreachable = Math.min(5, unreachable + 1);
        later(Math.min(60_000, 2_000 * 2 ** unreachable));
        return;
      }
      failures++;
      // Said on its status, and the copy stays: the chat's next turn or the next start carries it.
      if (failures >= 5) {
        finish();
        noteSteerFailed(sessionKey, item.id);
        console.warn(`[steer] ${sessionKey} ${item.id}: not sent after ${failures} refusals, kept in the chat's line`);
        return;
      }
      later(Math.min(60_000, 2_000 * 2 ** failures));
    };
    const attempt = async (): Promise<void> => {
      if (done || sending) return;
      const kept = getWaiting(sessionKey, key);
      // A person's Stop holds it: the chat's next turn carries it.
      if (kept?.stopped) { finish(); return; }
      // Handed over by a phone and out of the line, or listed again under another id: a Stop gave it back
      // (CHAT-QUEUE-12), a turn had it, or «send now» gave it to the running turn.
      const gone = () => item.meta.replay?.handedOver === true && getWaiting(sessionKey, key)?.id !== item.id;
      if (gone()) { finish(); return; }
      // Claimed by the turn that survived with the CLI, or already decided by it (read, stopped): not this try's.
      if (wired && !kept?.restored) { finish(); return; }
      if (chatBusy(sessionKey)) { later(5_000); return; }
      // Nobody adopted a turn for it: the CLI that had it is gone.
      if (wired) { wired = false; releaseLine(sessionKey, key); }
      sending = true;
      // One send of the chat at a time: looked at again once it is this one's.
      const free = await chatLane(sessionKey);
      try {
        if (gone()) { finish(); return; }
        if (chatBusy(sessionKey)) { later(5_000); return; }
        // A chat archived or deleted meanwhile gets no turn from the machine, as in the resume sweep.
        const topic = ctx.getTopicBySessionKey(sessionKey);
        if (!topic || !chatTakesTurns(ctx.db, topic, sessionKey)) {
          finish();
          leaveLine(sessionKey, key);
          noteSteerFailed(sessionKey, item.id);
          console.warn(`[steer] ${sessionKey} ${item.id}: the chat is ${topic ? "archived" : "gone"}, not sent`);
          return;
        }
        const url = new URL("http://localhost/api/chat");
        const init = { method: "POST", headers: { "content-type": "application/json" }, body: sent };
        const req = item.meta.restored ? internalRequest(url, init) : new Request(url, init);
        replayAuthors.set(req, item.meta.author);
        const byPerson = item.meta.replay?.byPerson === true;
        waitingReplays.add(req);
        if (listedSender) declareSender(req, listedSender);
        else if (item.meta.route || byPerson) declareSender(req, { ...(item.meta.route ? { route: item.meta.route } : {}), ...(byPerson ? { byPerson } : {}) });
        if (item.meta.replay?.recallTrusted === true) trustedRecallReplays.add(req);
        const resp = await route(req, url, "/api/chat", "POST");
        // Held by the machine ceiling, which sends it from now on. It stays in
        // line: the turn that opens first still carries it with the others.
        if (resp?.status === 202 && ((await resp.clone().json().catch(() => null)) as { code?: unknown } | null)?.code === "machine_busy") {
          finish();
          return;
        }
        if (resp?.ok) {
          finish();
          const reader = resp.body?.getReader();
          if (reader) void (async () => { while (!(await reader.read()).done) { /* drain */ } })().catch(() => {});
          const row = takenKeys.lookup(`${sessionKey} ${key}`) ?? rowStoredUnderKey(ctx.db, sessionKey, key);
          if (row) waitingCarried(sessionKey, item.id, row);
          settleLine(sessionKey, key);
          console.log(`[steer] ${sessionKey} ${item.id}: not taken by the turn, sent as a turn of its own`);
          return;
        }
        const answer = (await resp?.json().catch(() => null)) as { code?: unknown; messageId?: unknown } | null;
        if (resp?.status === 409 && answer?.code === "duplicate_message") {
          finish();
          settleLine(sessionKey, key);
          if (typeof answer.messageId === "string") waitingCarried(sessionKey, item.id, answer.messageId);
          return;
        }
        if (resp?.status === 409 && answer?.code === "stream_in_flight") { later(5_000); return; }
        const passing = !resp || resp.status >= 500 || answer?.code === "topics_routing_incompatible";
        refused(`the chat route answered ${resp?.status ?? "nothing"} ${String(answer?.code ?? "")}`, passing);
      } catch (err) {
        // Not a refusal the route wrote: a throw (a busy database on the row's
        // append). Called with `void`, it would end the process.
        refused(`the chat route threw: ${err instanceof Error ? err.message : String(err)}`, true);
      } finally {
        free();
        sending = false;
      }
    };
    // One the CLI was given waits a moment: the adoption of its turn claims it.
    if (wired) later(5_000); else void attempt();
  }

  /** What was in line when the process stopped, and is still to send. */
  const toSend: Array<{ sessionKey: string; item: SteerItem }> = [];

  /** What was in line when the process stopped goes back in line, before any request. */
  function restoreStoredLine(): void {
    let stored: ReturnType<typeof storedLine>;
    try { stored = storedLine(); } catch (err) {
      console.warn(`[chat] the waiting line cannot be read: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const { sessionKey, waiting } of stored) {
      if (getWaiting(sessionKey, waiting.key)) continue;
      restoreLine(sessionKey, waiting);
      // One a Stop held is back in line and sends nothing by itself.
      if (waiting.stopped) continue;
      waitingInLine(sessionKey, waiting.id);
      const body = waiting.body;
      toSend.push({ sessionKey, item: {
        id: waiting.id,
        text: waiting.text,
        meta: {
          key: waiting.key, dispatched: body.dispatched === true,
          dispatchedFor: Array.isArray(body.dispatchedFor) ? body.dispatchedFor as string[] : [],
          author: waiting.author as SteerMeta["author"], into: null,
          replay: { ...body, ...(waiting.sender.byPerson ? { byPerson: true } : {}) },
          route: waiting.sender.route as MessageRoute | undefined, restored: true,
        },
      } });
    }
  }

  function sendStoredLine(): void {
    const stored = toSend.splice(0);
    if (stored.length === 0) return;
    console.log(`[chat] ${stored.length} message(s) were waiting for a turn, sending them`);
    for (const { sessionKey, item } of stored) replayReturnedSteer(sessionKey, item);
  }

  return { steerStatus, restoreStoredLine, sendStoredLine, authorFor, senderAuthors, trustedRecallReplays, waitingReplays, pendingSteerBySlot, replayFieldsOf, steerIntoRunningTurn, queueUntilIdle, resendHeldChat, replayReturnedSteer };
}
