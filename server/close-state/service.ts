/**
 * THE CLOSE VERDICT OF EVERY OPEN CHAT, kept current and told to the windows (CHAT-CLOSE-02).
 *
 * Built like the external waits (`server/attention/external-waits.ts`): whoever
 * changes a fact already announces it with a frame, the frame asks for a pass,
 * one pass serves a whole burst, and only the chats whose verdict changed are
 * broadcast. The tail of a chat is read again only when that chat moved.
 */
import type { Database } from "bun:sqlite";
import { topicIdOfSubject } from "../../shared/attention";
import { allExternalWaits, readExternalWaits } from "../attention/external-waits";
import {
  cardWaitKey, closeVerdict, type CloseDeclaration, type CloseHandoffOffer, type CloseState, type CloseVerdict, type CloseWait, type WSCloseStateUpdatedMessage,
} from "../../shared/close-state";
import { HandoffRefused, recordHandoff, undoHandoff, type HandoffEnd } from "./handoff";
import {
  cardWait, chatsOfCards, findCard, personWroteAfter, prWait, readDeclarations, readOpenCards, readOpenTopics, readPending, readFollowUp, readSettled, readTail, resolveTextWaits, type CardRow, type ChatTail, type OpenTopic,
} from "./reader";

export class CloseStateRefused extends Error {
  constructor(message: string, readonly code: "invalid" | "not_found" | "stale") { super(message); }
}

type ChatRef = Pick<OpenTopic, "id" | "name" | "sessionKey">;

export interface CloseStateDeps {
  db: Database;
  /** The words that say "it can be closed" on this install. */
  phrases: () => readonly string[];
  /** A turn, background work, a sub-agent or a command the chat waits for. */
  working: (topic: OpenTopic) => boolean;
  /** The question a chat with no turn left on screen, or null. */
  asking?: (topicId: string) => string | null;
  /**
   * Does a `turn-end` hook of the install run on this chat's turns, and is one of
   * them declared as the end-of-work turn? Asked once a pass: the answer reads a file.
   */
  closingHook?: () => (topic: OpenTopic) => "none" | "undeclared" | "declared";
  broadcast: (message: WSCloseStateUpdatedMessage) => void;
  /** A card changed hands: its frame goes out again. */
  cardChanged?: (taskId: string) => void;
  /** A pull request wait changed hands. */
  waitsChanged?: () => void;
  now?: () => Date;
  coalesceMs?: number;
}

export interface TopicVerdict extends CloseVerdict {
  /**
   * The automatic archive may take it: somebody said so, nothing said it back,
   * the words or the declaration are the end of the chat, and the end-of-work
   * turn is on record as finished. An install with `turn-end` hooks and none
   * declared `endOfWork` gives no way to tell, so nothing is archived there.
   */
  archivable: boolean;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_WAITS = 10;
const COALESCE_MS = 250;
const WARM_SLICE_MS = 10;
/** Past this many cards the memory starts again: a forgotten card costs one extra pass, nothing more. */
const CARD_SIGNATURES_KEEP = 5000;
/** A hook has a minute to answer (`MAX_HOOK_TIMEOUT_MS`): before twice that, "not on record" only means "not yet". */
const FOLLOW_UP_GRACE_MS = 120_000;
/** A timer longer than this is asked again on the way: the far future needs no clock of its own. */
const MAX_TIMER_MS = 3_600_000;
const line = (v: unknown, max = 160) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Reads what the agent declared, as typed references. Throws `CloseStateRefused` with words the model can act on. */
export function parseDeclaration(db: Database, body: Record<string, unknown> | null, now: Date): CloseDeclaration {
  const refuse = (m: string): never => { throw new CloseStateRefused(m, "invalid"); };
  const state = body?.state;
  if (state !== "closable" && state !== "waiting") return refuse("'state' must be 'closable' or 'waiting'");
  const raw = Array.isArray(body?.waits) ? (body.waits as Array<Record<string, unknown> | null>) : [];
  if (state === "closable" && raw.length) refuse("'closable' waits for nothing: declare 'waiting' with these waits, or drop them");
  if (state === "waiting" && !raw.length) refuse("'waiting' needs 'waits': say what the chat waits for");
  if (raw.length > MAX_WAITS) refuse(`at most ${MAX_WAITS} waits`);
  const waits = raw.map((w): CloseWait => {
    const note = line(w?.note);
    switch (w?.kind) {
      case "pr": {
        const repo = line(w.repo, 200);
        const prNumber = Number(w.number);
        if (!REPO.test(repo) || !Number.isInteger(prNumber) || prNumber <= 0) return refuse("a 'pr' wait needs 'repo' (owner/name) and 'number'");
        return { ...prWait(repo, prNumber), label: note };
      }
      case "card": {
        const card = findCard(db, line(w.task_id, 64));
        return card ? cardWait(card) : refuse(`no card '${line(w.task_id, 64)}': give its full id`);
      }
      case "person": {
        const who = line(w.who);
        if (!who) return refuse("a 'person' wait needs 'who'");
        const label = note ? `${who}: ${note}` : who;
        return { key: `person:${label.toLowerCase()}`, kind: "person", label };
      }
      case "time": {
        const at = Date.parse(line(w.at, 64));
        if (!Number.isFinite(at) || at <= now.getTime()) return refuse("a 'time' wait needs 'at', a future ISO time");
        const iso = new Date(at).toISOString();
        return { key: `time:${iso}`, kind: "time", label: note, at: iso };
      }
      default: return refuse("each wait needs 'kind': pr, card, person or time");
    }
  });
  return { state, reason: line(body?.reason, 300), waits, declaredAt: now.toISOString() };
}

/** The one other chat that already follows everything `waits` names, or null. */
function offerOf(
  topicId: string, waits: readonly CloseWait[], followers: ReadonlyMap<string, ReadonlySet<string>>, cards: ReadonlyMap<string, CardRow>,
  topics: ReadonlyMap<string, OpenTopic>, tails: ReadonlyMap<string, ChatTail>,
): CloseHandoffOffer | null {
  if (!waits.length || waits.some((w) => w.kind !== "pr" && w.kind !== "card")) return null;
  let candidates: string[] | null = null;
  for (const w of waits) {
    const opener = w.taskId ? cards.get(w.taskId)?.opener ?? null : null;
    const fits = [...(followers.get(w.key) ?? [])].filter((id) => id !== topicId && (opener === null || opener === topicId || opener === id));
    candidates = candidates === null ? fits : candidates.filter((id) => fits.includes(id));
    if (!candidates.length) return null;
  }
  const best = (candidates ?? []).sort((a, b) => (tails.get(b)?.lastAt ?? "").localeCompare(tails.get(a)?.lastAt ?? "") || a.localeCompare(b))[0];
  const topic = best ? topics.get(best) : undefined;
  return topic ? { topicId: topic.id, name: topic.name } : null;
}

export function createCloseStates(deps: CloseStateDeps) {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  const tails = new Map<string, ChatTail>();
  /** When a chat still inside its hook's grace must be looked at again. */
  let wakeAt = Infinity;
  const cardSignatures = new Map<string, string>();
  let phrasesRead = "";
  let verdicts = new Map<string, TopicVerdict>();
  let published = new Map<string, CloseState>();
  /** `published` as JSON, to tell a change from a repeat. */
  let sent = new Map<string, string>();
  let started = false;
  let pending: ReturnType<typeof setTimeout> | null = null;
  let clock: ReturnType<typeof setTimeout> | null = null;

  /**
   * The first reading of every tail, a few at a time: on a cold disk the whole
   * lot takes seconds, and the server has turns to stream meanwhile.
   */
  async function warmUp(): Promise<void> {
    const phrases = deps.phrases();
    phrasesRead = phrases.join("\n");
    let since = performance.now();
    for (const topic of readOpenTopics(db)) {
      if (!tails.has(topic.id)) tails.set(topic.id, readTail(db, topic.sessionKey, phrases));
      if (performance.now() - since < WARM_SLICE_MS) continue;
      await Bun.sleep(0);
      since = performance.now();
    }
  }
  let warm: Promise<void> | null = null;

  /** One pass over every open chat. Pure reading: nothing is published here. */
  function compute(at: Date): { states: Map<string, CloseState>; verdicts: Map<string, TopicVerdict> } {
    const phrases = deps.phrases();
    if (phrases.join("\n") !== phrasesRead) { tails.clear(); phrasesRead = phrases.join("\n"); }
    const list = readOpenTopics(db);
    const topics = new Map(list.map((t) => [t.id, t]));
    for (const id of tails.keys()) if (!topics.has(id)) tails.delete(id);
    const cards = readOpenCards(db);
    const pendingFacts = readPending(db, list, cards, allExternalWaits() ?? readExternalWaits(db, at), at);
    const declarations = readDeclarations(db);
    const inputs = list.flatMap((topic) => {
      let tail = tails.get(topic.id);
      if (!tail || (tail.unsettled && deps.working(topic)) || tail.lastOrder !== topic.lastOrder) { tail = readTail(db, topic.sessionKey, phrases); tails.set(topic.id, tail); }
      if (tail.empty) return [];
      return [{ topic, tail, declaration: declarations.get(topic.id) ?? null, textWaits: resolveTextWaits(db, topic.sessionKey, tail.phrase) }];
    });
    wakeAt = Infinity;
    const settled = readSettled(db, inputs.flatMap((i) => [...i.textWaits, ...(i.declaration?.waits ?? [])]), cards);
    const next = new Map<string, TopicVerdict>();
    const unfollowed = new Set<string>();
    const hooked = deps.closingHook?.() ?? (() => "none" as const);
    const followers = new Map<string, Set<string>>();
    const carried = new Set([...cards.values()].filter((c) => c.carriesItself).map((c) => cardWaitKey(c.id)));
    for (const { topic, tail, declaration, textWaits } of inputs) {
      const facts = pendingFacts.get(topic.id) ?? [];
      const asked = deps.asking?.(topic.id) ?? null;
      const declarationStands = !!declaration && (tail.brokenAt === null || tail.brokenAt <= declaration.declaredAt);
      const personWroteSince = !!declaration && personWroteAfter(db, topic.sessionKey, declaration.declaredAt);
      const verdict = closeVerdict({
        working: deps.working(topic), declaration, declarationStands, personWroteSince,
        text: { verdict: tail.phrase.verdict, stands: tail.stands, asks: tail.asks, questions: tail.questions, waits: textWaits },
        unanswered: tail.unanswered, cutShort: tail.cutShort,
        pending: asked === null ? facts : [...facts, { key: "question:on-screen", kind: "question", label: asked }],
        settled, carried, now: at.getTime(),
      });
      const declared = verdict.declared;
      const ended = verdict.explicit && verdict.phase === "closable";
      const hook = ended ? hooked(topic) : "none";
      let followedUp = hook === "none";
      if (hook === "declared") {
        followedUp = readFollowUp(db, topic.sessionKey, declared ? declaration!.declaredAt : null, phrases) === "done";
        const graceEnds = Date.parse(tail.lastAt) + FOLLOW_UP_GRACE_MS;
        if (!followedUp && graceEnds > at.getTime()) wakeAt = Math.min(wakeAt, graceEnds);
        else if (!followedUp) unfollowed.add(topic.id);
      }
      next.set(topic.id, { ...verdict, archivable: ended && (declared || tail.phraseIsLast) && followedUp });
      if (topic.madeBy === null) for (const w of verdict.waits) followers.set(w.key, (followers.get(w.key) ?? new Set()).add(topic.id));
    }
    const boardChats = chatsOfCards(cards);
    const states = new Map<string, CloseState>();
    for (const [id, v] of next) {
      if (boardChats.has(id)) continue; // the board closes the chat of a card still open
      states.set(id, { phase: v.phase, waits: v.waits, ...(unfollowed.has(id) ? { followUp: "missing" as const } : {}), handoff: v.phase === "waiting" ? offerOf(id, v.waits, followers, cards, topics, tails) : null });
    }
    return { states, verdicts: next };
  }

  /** Reads again and tells the windows every chat whose verdict changed. */
  function refresh(): void {
    const at = now();
    const next = compute(at);
    verdicts = next.verdicts;
    published = next.states;
    const before = sent;
    sent = new Map([...published].map(([id, s]) => [id, JSON.stringify(s)]));
    if (started) {
      for (const [topicId, json] of sent) if (before.get(topicId) !== json) deps.broadcast({ type: "close-state:updated", topicId, state: published.get(topicId)! });
      for (const topicId of before.keys()) if (!sent.has(topicId)) deps.broadcast({ type: "close-state:updated", topicId, state: null });
    }
    started = true;
    armClock(at.getTime());
  }

  /** The next moment a chat waits for is nobody's frame: a timer asks for the pass. */
  function armClock(at: number): void {
    if (clock) clearTimeout(clock);
    clock = null;
    const next = Math.min(wakeAt, ...[...verdicts.values()].flatMap((v) => v.waits.flatMap((w) => (w.at ? [Date.parse(w.at)] : []))));
    if (!Number.isFinite(next)) return;
    clock = setTimeout(() => { clock = null; safeRefresh(); }, Math.min(Math.max(next - at, 0) + 50, MAX_TIMER_MS));
    clock.unref?.();
  }

  function safeRefresh(): void {
    try { refresh(); } catch (err) { console.warn("[close-state] pass failed:", err instanceof Error ? err.message : err); }
  }

  function schedule(): void {
    if (pending) return;
    pending = setTimeout(() => { pending = null; safeRefresh(); }, deps.coalesceMs ?? COALESCE_MS);
    pending.unref?.();
  }

  function forget(sessionKey: unknown, topicId: unknown): void {
    if (typeof topicId === "string") { tails.delete(topicId); return; }
    if (typeof sessionKey !== "string") return;
    const t = db.query("SELECT id FROM topics WHERE session_key = ?").get(sessionKey) as { id: string } | null;
    if (t) tails.delete(t.id);
  }

  /** A card frame that moves nothing a verdict reads (a comment, its live usage) asks for no pass. */
  function cardMoved(type: string, raw: unknown): boolean {
    if (!type.startsWith("task:") || type === "task:usage-live") return false;
    const task = raw as Record<string, unknown> | undefined;
    if (typeof task?.id !== "string") return true;
    const signature = JSON.stringify(["status", "archived", "openerTopicId", "text", "topicId", "assignedTopicId", "parentTaskId", "description", "descriptionPreview", "bar", "dispatchState"].map((f) => task[f] ?? null));
    if (cardSignatures.get(task.id) === signature) return false;
    if (cardSignatures.size >= CARD_SIGNATURES_KEEP) cardSignatures.clear();
    cardSignatures.set(task.id, signature);
    return true;
  }

  function openTopic(where: "id" | "session_key", value: string): ChatRef {
    const t = db.query(`SELECT id, name, session_key AS sessionKey FROM topics WHERE ${where} = ? AND archived = 0`).get(value) as ChatRef | null;
    if (!t) throw new CloseStateRefused("no open chat for this id", "not_found");
    return t;
  }
  const endOf = (t: ChatRef): HandoffEnd => ({ topicId: t.id, sessionKey: t.sessionKey });
  const handed = (cards: readonly string[]) => { for (const id of cards) deps.cardChanged?.(id); deps.waitsChanged?.(); };

  return {
    refresh,
    /** The verdict of one chat as last told to the windows. */
    published: (topicId: string): CloseState | undefined => published.get(topicId),
    /** Every verdict on the wire, by topic id, current. */
    async all(): Promise<Record<string, CloseState>> {
      await (warm ??= warmUp().catch((err) => { console.warn("[close-state] first reading failed:", err instanceof Error ? err.message : err); }));
      refresh();
      return Object.fromEntries(published);
    },
    /** The verdicts with what the automatic archive needs, current. */
    verdicts(): ReadonlyMap<string, TopicVerdict> {
      refresh();
      return verdicts;
    },
    /** The agent's declaration, addressed by its session. Returns what the chat still waits for. */
    declare(sessionKey: string, body: Record<string, unknown> | null): CloseState {
      const topic = openTopic("session_key", sessionKey);
      const d = parseDeclaration(db, body, now());
      db.query(
        `INSERT INTO chat_close_declarations (topic_id, state, reason, waits_json, declared_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(topic_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, waits_json = excluded.waits_json, declared_at = excluded.declared_at`,
      ).run(topic.id, d.state, d.reason, JSON.stringify(d.waits), d.declaredAt);
      tails.delete(topic.id);
      refresh();
      const v = verdicts.get(topic.id);
      return published.get(topic.id) ?? { phase: v?.phase ?? "working", waits: v?.waits ?? [], handoff: null };
    },
    /** The pull requests a chat names and no open wait polls. */
    watchedPullRequests(): Array<{ repo: string; prNumber: number }> {
      const polled = new Set((db.query("SELECT repo, pr_number FROM pr_waits WHERE state = 'open'").all() as Array<{ repo: string; pr_number: number }>).map((r) => prWait(r.repo, r.pr_number).key));
      const out = new Map<string, { repo: string; prNumber: number }>();
      for (const v of verdicts.values()) for (const w of v.waits) if (w.repo && w.prNumber && !polled.has(w.key)) out.set(w.key, { repo: w.repo, prNumber: w.prNumber });
      return [...out.values()];
    },
    /** GitHub says a pull request is merged or closed: every wait on it settles. */
    pullRequestEnded(repo: string, prNumber: number, state: "MERGED" | "CLOSED"): void {
      const r = db.query("INSERT INTO pull_request_ends (repo, pr_number, state, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(repo, prNumber, state, now().toISOString());
      if (r.changes > 0) schedule();
    },
    handOff(topicId: string, toTopicId: string): { handoffId: string } {
      const from = openTopic("id", topicId);
      const to = openTopic("id", toTopicId);
      refresh();
      const state = published.get(topicId);
      // The offer is checked again: between the frame and the click the other chat may have closed or stopped waiting.
      if (state?.handoff?.topicId !== toTopicId) throw new CloseStateRefused("that chat does not follow what this one waits for any more", "stale");
      let done: ReturnType<typeof recordHandoff>;
      try { done = recordHandoff(db, endOf(from), endOf(to), state.waits, now()); } catch (e) {
        if (e instanceof HandoffRefused) throw new CloseStateRefused(e.message, "stale");
        throw e;
      }
      handed(done.cards);
      schedule();
      return { handoffId: done.id };
    },
    undoHandOff(topicId: string, handoffId: string): { restored: number; missed: number } {
      const t = db.query("SELECT id, name, session_key AS sessionKey FROM topics WHERE id = ?").get(topicId) as ChatRef | null;
      const done = t ? undoHandoff(db, endOf(t), handoffId, now()) : null;
      if (!done) throw new CloseStateRefused("no such hand-over", "not_found");
      handed(done.cards);
      schedule();
      return { restored: done.restored, missed: done.missed };
    },
    /** An outbound frame: does it move a fact a verdict is made of? */
    noteFrame(m: { type?: unknown; topicId?: unknown; sessionKey?: unknown; subject?: unknown; row?: unknown; task?: unknown }): void {
      if (typeof m.type !== "string" || m.type === "close-state:updated" || !started) return;
      if (m.type === "attention:updated") {
        const subject = (m.row as { subject?: unknown } | undefined)?.subject ?? m.subject;
        const id = typeof subject === "string" ? topicIdOfSubject(subject) : null;
        if (!id) return;
        tails.delete(id);
        schedule();
        return;
      }
      if (MESSAGE_FRAMES.has(m.type)) { forget(m.sessionKey, m.topicId); schedule(); return; }
      if (FACT_FRAMES.has(m.type) || cardMoved(m.type, m.task)) schedule();
    },
    schedule,
    stop(): void {
      if (pending) clearTimeout(pending);
      if (clock) clearTimeout(clock);
      pending = clock = null;
    },
  };
}

/** The frames after which the last words of a chat may be others. */
const MESSAGE_FRAMES = new Set(["message:new", "stream:end", "stream:error", "topic:created"]);
/** The frames of the other facts; the cards' are every `task:*` one. */
const FACT_FRAMES = new Set(["goal:updated", "open-questions:updated", "mail-wait:changed", "background:changed", "turn:queued", "topic:archived", "topic:updated", "cron:updated"]);

export type CloseStates = ReturnType<typeof createCloseStates>;

/** The one instance of the server: whoever broadcasts tells it about every frame. A no-op until started. */
let active: CloseStates | null = null;

export function startCloseStates(deps: CloseStateDeps): CloseStates {
  active?.stop();
  active = createCloseStates(deps);
  return active;
}

export function noteCloseStateFrame(message: Parameters<CloseStates["noteFrame"]>[0]): void {
  active?.noteFrame(message);
}
