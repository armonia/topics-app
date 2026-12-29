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
 */
import type { DeclaredSender } from "./message-route";
import { holdUntilResumed } from "../services/turn-gate";
import { forgetWaitingMessages } from "./waiting-messages";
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

/** `"paused"`: held again by its project, which keeps its own copy. A throw keeps the copy that sent it. */
type SendHeld = (sessionKey: string, payload: string, sender: DeclaredSender | undefined, internal: boolean) => Promise<"paused" | void>;

/** The id prefix of a message the project pause holds: it waits for its project, not for a place. */
const PAUSED = "pause\u0000";

/** Sends a message the project pause held. Its copy goes once the chat has it. */
async function sendPaused(turn: HeldTurn, send: SendHeld): Promise<void> {
  try {
    if (await send(turn.sessionKey, turn.payload, turn.sender, turn.internal === true) !== "paused") store?.delete(turn.id);
  } catch (err) {
    console.warn(`[chat] held turn of ${turn.sessionKey}, sent again at the next start:`, err);
  }
}

/** Parks a turn until its project goes on. On disk before the answer says it is held. */
export function holdForProject(projectId: string, holdKey: string, turn: Omit<HeldTurn, "id">, send: SendHeld): void {
  const held: HeldTurn = { id: `${PAUSED}${holdKey}`, ...turn };
  store?.put(held);
  holdUntilResumed(projectId, holdKey, () => sendPaused(held, send));
}

const waiting = new Set<string>();
let store: HeldTurnStore | null = null;
let sender: SendHeld | null = null;

export function setHeldTurnStore(next: HeldTurnStore | null): void { store = next; }
/** The chat router's own way to send a held message again. */
export function registerHeldSender(send: SendHeld): void { sender = send; }

function park(ceiling: TurnCeiling, turn: HeldTurn, send: SendHeld): void {
  if (waiting.has(turn.id)) return;
  waiting.add(turn.id);
  void ceiling.admit(turn.sessionKey)
    .then(() => {
      // Out before the send: a send the route parks again takes the entry back.
      waiting.delete(turn.id);
      return send(turn.sessionKey, turn.payload, turn.sender, turn.internal === true);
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

let restored: ((turn: HeldTurn) => void) | null = null;

/** Told of each message a restart found still in line: the chat's next turn carries it with the others. */
export function onHeldTurnRestored(hear: (turn: HeldTurn) => void): void {
  restored = hear;
}

let storedLineSender: (() => void) | null = null;
/** The chat router's way to send what its own line held: sent with the held turns, once the survivors are adopted. */
export function registerStoredLineSender(send: () => void): void { storedLineSender = send; }

/** The messages a restart found still in line. */
export function restoreHeldTurns(): void {
  storedLineSender?.();
  const ceiling = sharedTurnCeiling();
  const send = sender;
  if (!send) return;
  for (const saved of store?.all() ?? []) {
    // Its project decides again: still paused, it is held as before.
    if (saved.id.startsWith(PAUSED)) { void sendPaused(saved, send); continue; }
    restored?.(saved);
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
export function _forgetHeldTurns(): void { waiting.clear(); forgetWaitingMessages(); }
