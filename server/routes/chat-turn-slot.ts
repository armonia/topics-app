/**
 * THE MACHINE CEILING AT THE CHAT'S DOOR (`services/turn-slots.ts`).
 *
 * Asked before the route does anything, so the duplicate check, the pause gate
 * and the busy gate all read the world as it is AFTER the wait.
 *
 * A person's message never waits. Everything that starts on its own does: a
 * wake, a resume, a scheduled job, a card turn, a sub-agent's prompt. An
 * in-process caller simply gets its answer later; a caller over HTTP (an agent,
 * a channel service) must not hang, so it gets 202 and the turn is sent again
 * once its place comes.
 */
import type { Database } from "bun:sqlite";
import { isInternalRequest } from "../lib/abort-cause";
import { isMachineBody, isPersonSender } from "../lib/chat-turn-origin";
import { getSubagentBySessionKey } from "../lib/subagent-store";
import { turnSlots } from "../services/turn-slots";

export interface ChatTurnSlotDeps {
  db: Database;
  agentAuthOk: (req: Request) => boolean;
  resolveSessionKey: (raw: unknown) => string | null;
  resend: (sessionKey: string, payload: string) => Promise<void>;
}

/** A card envelope that carries a comment a person wrote is that person's message. */
function deliversPersonComment(db: Database, ids: unknown): boolean {
  if (!Array.isArray(ids)) return false;
  try {
    const read = db.query("SELECT author FROM task_comments WHERE id = ?");
    return ids.some((id) => {
      const author = (read.get(String(id)) as { author?: string } | null)?.author;
      return !!author && !/^(system$|verifier$|agent)/.test(author);
    });
  } catch { return false; }
}

/** Null: go on with the route. A response: the turn is queued, answer with it. */
export async function awaitTurnSlot(deps: ChatTurnSlotDeps, req: Request): Promise<Response | null> {
  let body: Record<string, unknown>;
  try { body = await req.clone().json() as Record<string, unknown>; } catch { return null; }
  // Adopting a turn that already runs starts nothing.
  if (!body || body.mode === "reattach" || body.mode === "woken") return null;
  const sessionKey = deps.resolveSessionKey(body.sessionKey);
  if (!sessionKey) return null;

  const internal = isInternalRequest(req);
  const fromAgent = !internal && (body.fromAgent === true || deps.agentAuthOk(req));
  const declared = !internal && (fromAgent || body.origin === "automation");
  const automatic = declared
    || isMachineBody(body)
    || !!body.ripresa
    || (!!body.dispatched && !isPersonSender(body) && !deliversPersonComment(deps.db, body.dispatchedFor))
    // The server's own unmarked prompt to a native sub-agent.
    || (internal && getSubagentBySessionKey(deps.db as never, sessionKey)?.runtime === "topics");
  if (!automatic) return null;

  const slots = turnSlots();
  const source = declared ? "agent" : "automation";
  if (declared && slots.wouldWait(sessionKey)) {
    const payload = JSON.stringify({ ...body, sessionKey, ...(fromAgent ? { fromAgent: true } : {}) });
    void slots.admit(sessionKey, source)
      .then((a) => (a.cancelled ? undefined : deps.resend(sessionKey, payload)))
      .catch((err) => console.warn(`[turn-slots] queued turn of ${sessionKey} not delivered:`, err));
    return new Response(JSON.stringify({ held: true, code: "machine_busy" }), { status: 202, headers: { "Content-Type": "application/json" } });
  }
  await slots.admit(sessionKey, source);
  return null;
}
