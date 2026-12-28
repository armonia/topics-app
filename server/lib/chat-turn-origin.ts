/**
 * WHO STARTS a turn that came in through `POST /api/chat` (project quota brake).
 *
 * The route is the one door for the turns of people, agents, channels and
 * scheduled jobs. The project pause (`services/turn-gate.ts`) lets a person's
 * message through and holds everything else, so the route must know which one
 * it is looking at. The rule, in this order:
 *
 *  0. A continuation the machine sends on its own (goal or turn-end hook
 *     nudge, a wake, a scheduled job body): an automation named after its kind, even when the
 *     request is internal. Only a person's message is exempt from the pause.
 *  1. A request the server built for itself (`internalRequest`): the PERSON
 *     default here. Those callers (board turn, wake, resume, the answer relay,
 *     a new chat's first message) ask the gate at their own door, with their
 *     own source; asking twice would hold a person's answer.
 *  2. The body declares `origin: "automation"`: an automation, whoever sends
 *     it. `originSource` names it (`scheduled-job` for a scheduled job,
 *     `channel-turn` otherwise). This is what a channel service or a job
 *     runner calls with. Declaring it can only make the turn WAIT, so it needs
 *     no trust.
 *  3. `fromAgent` or an agent credential: an agent writing to a chat
 *     (`send_chat_message`). An agent is never a person.
 *  4. The body carries a channel `sender` (the trusted `sender` field, owner
 *     only) that is not the owner: somebody writing on WhatsApp or Discord.
 *     The owner's own channel message stays a person's.
 *  5. Anything else is a person: the app's composer sends none of the above,
 *     so it passes untouched.
 */
import type { MessageRoute } from "../../shared/types";
import { automation, PERSON, type AutomationSource, type TurnOrigin } from "../services/turn-gate";

const DECLARABLE: ReadonlySet<AutomationSource> = new Set<AutomationSource>(["scheduled-job", "channel-turn", "agent-chat"]);

/** The automation a continuation body stands for, null when the body carries none. */
function continuationSource(body: Record<string, unknown>): AutomationSource | null {
  if (body.hookNudge) return "hook-nudge";
  if (body.goalNudge) return "goal-nudge";
  if (body.processExit) return "process-exit-wake";
  if (body.subagentResults) return "subagent-wake";
  if (body.cardOutcome) return "card-outcome-wake";
  // A scheduled job's own turn (agent-action sends `scheduledJob` and nothing else that names an origin).
  if (body.scheduledJob) return "scheduled-job";
  return null;
}

/** True when the body marks a turn the machine produced, never a person's message. One definition for the pause gate and for `sentByPerson`. */
export function isMachineBody(body: Record<string, unknown>): boolean {
  return continuationSource(body) !== null;
}

/** True when a channel body declares `sender.kind: "person"`: a real person's message relayed as a dispatch. The caller still checks the sender is trusted. */
export function isPersonSender(body: Record<string, unknown>): boolean {
  const s = body.sender;
  return !!s && typeof s === "object" && (s as Record<string, unknown>).kind === "person";
}

/**
 * True when the body is a wake the machine sends by itself: a command's end, the
 * results of sub-agents, a card's outcome. Narrower than `isMachineBody` (no
 * nudges, no scheduled job: those carry their own request) and it reads the
 * payload, so an empty `subagentResults` list is not a wake.
 */
export function isAutomaticWake(body: Record<string, unknown>): boolean {
  if (body.processExit || body.cardOutcome) return true;
  return Array.isArray(body.subagentResults) && body.subagentResults.length > 0;
}

/**
 * True when the body is a nudge the machine sends after a turn ended (the goal
 * loop, a `turn-end` hook). A nudge continues the turn before it, so it is
 * unattended exactly when that turn was (`answersWakeRow`, SUBAGENT-33).
 */
export function isNudge(body: Record<string, unknown>): boolean {
  const positive = (v: unknown) => typeof v === "number" && v > 0;
  return positive(body.goalNudge) || positive(body.hookNudge);
}

/**
 * A person's words steered into a turn a wake opened: someone is there now, so
 * the turn's questions go back on screen. An agent's words leave it unattended
 * (SUBAGENT-33). `into` names the turn the words joined; without it, every
 * unattended turn of the session.
 */
export function attendedBySteer(
  top: { unattended?: true; messageId: string; shadowed?: unknown } | undefined,
  meta: { into: string | null; replay?: Record<string, unknown> },
): void {
  if (meta.replay?.fromAgent === true) return;
  for (let s = top; s; s = s.shadowed as typeof top) {
    if (s.unattended && (!meta.into || s.messageId === meta.into)) delete s.unattended;
  }
}

/**
 * The mark of a steered row (CHAT-QUEUE-08): the turn it joined, and whether an
 * agent wrote it. After a restart the row is all that is left to read, and
 * `byAgent` keeps an agent's steer from making a woken turn attended there too
 * (`answersWakeRow`, SUBAGENT-33).
 */
export function steeredMark(meta: { into: string | null; replay?: Record<string, unknown>; route?: MessageRoute }): { kind: "steered"; into?: string; byAgent?: true; route?: MessageRoute } {
  return {
    kind: "steered",
    ...(meta.into ? { into: meta.into } : {}),
    ...(meta.replay?.fromAgent === true ? { byAgent: true as const } : {}),
    ...(meta.route ? { route: meta.route } : {}),
  };
}

export function chatTurnOrigin(input: {
  internal: boolean;
  sentByAgent: boolean;
  /** A channel `sender` the route accepted (owner-only field) and that is not the owner. */
  channelSender: boolean;
  body: Record<string, unknown>;
}): TurnOrigin {
  const continued = continuationSource(input.body);
  if (continued) return automation(continued);
  if (input.internal) return PERSON;
  if (input.body.origin === "automation") {
    const named = input.body.originSource as AutomationSource;
    return automation(DECLARABLE.has(named) ? named : "channel-turn");
  }
  if (input.sentByAgent) return automation("agent-chat");
  if (input.channelSender) return automation("channel-turn");
  return PERSON;
}
