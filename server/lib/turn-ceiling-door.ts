/**
 * THE MACHINE CEILING AT THE CHAT ROUTE'S DOOR (`services/turn-ceiling.ts`).
 *
 * A request the server built for itself (a wake, a resume, a sub-agent's prompt)
 * waits here until it may start: nobody is holding a socket open for it, and its
 * sender keeps its own durable copy until the route answers. A request from
 * outside (an agent's `send_chat_message`, a channel) is answered at once with
 * `held` and sent again when its turn comes: an HTTP call left without bytes for
 * minutes is cut by the server. Its copy is the one here, written to disk, so a
 * restart does not lose it.
 *
 * The messages one sender left in line for one chat go out TOGETHER, as one.
 */
import type { DeclaredSender } from "./message-route";
import { hasServerFields } from "./user-row-marks";
import { sharedTurnCeiling, type TurnCeiling } from "../services/turn-ceiling";

export interface HeldTurn {
  id: string; sessionKey: string; payload: string;
  /** The server built the request: its marks (a goal nudge) are taken again when it is sent. */
  internal?: true;
  /** Who sent it, proven when it arrived: the credential is not in the payload. */
  sender?: DeclaredSender;
}

/** Requests of the server whose sender keeps no copy: parked on disk like an outside one. */
const withoutCopy = new WeakSet<Request>();
export function parkWhenFull(req: Request): Request { withoutCopy.add(req); return req; }

export interface HeldTurnStore {
  put(turn: HeldTurn): void;
  delete(id: string): void;
  all(): HeldTurn[];
}

type SendHeld = (sessionKey: string, payload: string, sender: DeclaredSender | undefined, internal: boolean) => Promise<void>;

const waiting = new Set<string>();
let store: HeldTurnStore | null = null;
let sender: SendHeld | null = null;

export function setHeldTurnStore(next: HeldTurnStore | null): void { store = next; }
/** The chat router's own way to send a held message again. */
export function registerHeldSender(send: SendHeld): void { sender = send; }

interface Said { messages?: Array<{ role?: string; content?: unknown }>; clientMessageId?: unknown }

/** What two held messages must share to leave as one; null for one that goes alone. */
function mergeKey(turn: HeldTurn): string | null {
  // The server's own requests carry marks that mean one thing each.
  const from = turn.sender;
  if (turn.internal || !(from?.sessionKey || from?.party || from?.route)) return null;
  const { messages, clientMessageId: _own, ...rest } = JSON.parse(turn.payload) as Said;
  const said = messages?.length === 1 && messages[0]!.role === "user" ? messages[0]!.content : null;
  if (typeof said !== "string" || said.trimStart().startsWith("/")) return null;
  // The sender's row in flight differs from one message to the next: the first one's stays.
  const { sourceMessageId: _row, ...who } = from;
  return JSON.stringify([turn.sessionKey, who, rest]);
}

/**
 * `turn`, carrying every other message of the same sender still in line for the
 * same chat. It is written before the others are taken off the disk: a stop in
 * between repeats a message, it loses none.
 */
function takeTheRest(turn: HeldTurn): HeldTurn {
  const key = mergeKey(turn);
  const rest = key === null ? [] : (store?.all() ?? []).filter((t) => t.id !== turn.id && waiting.has(t.id) && mergeKey(t) === key);
  if (!rest.length) return turn;
  const body = JSON.parse(turn.payload) as Said;
  const said = [turn, ...rest].map((t, i) => `[message ${i + 1} of ${rest.length + 1}]\n${String((JSON.parse(t.payload) as Said).messages![0]!.content)}`);
  body.messages![0]!.content = `${said.length} messages sent while this chat could not take them, oldest first.\n\n${said.join("\n\n")}`;
  const merged = { ...turn, payload: JSON.stringify(body) };
  store?.put(merged);
  for (const other of rest) { waiting.delete(other.id); store?.delete(other.id); }
  return merged;
}

function park(ceiling: TurnCeiling, turn: HeldTurn, send: SendHeld): void {
  if (waiting.has(turn.id)) return;
  waiting.add(turn.id);
  void ceiling.admit(turn.sessionKey)
    .then(() => {
      // Gone already: it left with another message of its sender.
      if (!waiting.has(turn.id)) return;
      const going = takeTheRest(turn);
      // Out before the send: a send the route parks again takes the entry back.
      waiting.delete(turn.id);
      return send(going.sessionKey, going.payload, going.sender, going.internal === true);
    })
    .then(() => { if (!waiting.has(turn.id)) store?.delete(turn.id); })
    .catch((err) => {
      // Still on disk: the next boot sends it.
      waiting.delete(turn.id);
      console.warn(`[turn-ceiling] the held turn of ${turn.sessionKey} did not start:`, err);
    });
}

/** True when the request was parked: the route answers 202 and starts nothing. */
export async function holdAtCeiling(input: {
  ceiling: TurnCeiling | null;
  sessionKey: string;
  req: Request;
  internal: boolean;
  /** Identifies a message, so a repeated send is parked once. */
  key: string;
  /** The request body to send again. */
  payload: string;
  sender?: DeclaredSender;
  send: SendHeld;
}): Promise<boolean> {
  const { ceiling, sessionKey, internal } = input;
  if (!ceiling || ceiling.tryAdmit(sessionKey)) return false;
  if (internal && !withoutCopy.has(input.req)) {
    await ceiling.admit(sessionKey);
    return false;
  }
  const turn = { id: `${sessionKey}\u0000${input.key}`, sessionKey, payload: input.payload, ...(internal ? { internal } : {}), ...(input.sender ? { sender: input.sender } : {}) };
  store?.put(turn);
  park(ceiling, turn, input.send);
  return true;
}

/** The messages a restart found still in line. */
export function restoreHeldTurns(): void {
  const ceiling = sharedTurnCeiling();
  const send = sender;
  if (!send) return;
  for (const saved of store?.all() ?? []) {
    // Rows written before `internal` was kept: the server's own fields say it.
    const turn: HeldTurn = hasServerFields(JSON.parse(saved.payload)) ? { ...saved, internal: true } : saved;
    if (ceiling) { park(ceiling, turn, send); continue; }
    // The ceiling was turned off since they were parked: nothing to wait for.
    void send(turn.sessionKey, turn.payload, turn.sender, turn.internal === true)
      .then(() => store?.delete(turn.id))
      .catch((err) => console.warn(`[turn-ceiling] the held turn of ${turn.sessionKey} did not start:`, err));
  }
}

/** Waits for a place if there is none; `onWait` runs first. True when it had to wait. */
export async function waitPlace(sessionKey: string, onWait: () => void = () => {}): Promise<boolean> {
  const ceiling = sharedTurnCeiling();
  if (!ceiling || ceiling.tryAdmit(sessionKey)) return false;
  onWait();
  await ceiling.admit(sessionKey);
  return true;
}

/** @internal Test seam: what a restart forgets. */
export function _forgetHeldTurns(): void { waiting.clear(); }
