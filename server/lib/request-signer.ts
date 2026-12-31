import type { Database } from "bun:sqlite";
import { agentAuthor, UNIDENTIFIED_AGENT_ID, UNKNOWN_AGENT_ID } from "../../shared/comment-author";
import { carriesAgentCredential } from "../services/visual-ok-gate";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { claimedSessionKey, SESSION_TOKEN_HEADER, sessionProof } from "../../scripts/lib/bridge/session-token";

/** The signature a person writes with: `by`, `author`, the status row. */
export const PERSON_SIGNER = "user";

export type RequestSigner =
  | { kind: "human"; author: typeof PERSON_SIGNER }
  | { kind: "agent"; author: string };

/**
 * THE ONE PLACE that decides who signs a write on the board routes (status
 * moves, review approve/reject, comments, attachments, land). Permissions do
 * not come from here: `actor: "human"` stays the gate.
 *
 * - Interface mark and no credential: the person, `user`.
 * - A session token with the session key it was minted for (two headers): `agent:<topic id>`, the
 *   id read off the credential, never off the body (a body can name anyone).
 * - Any other credential (daemon token, `x-agent-token`, a bearer, a foreign
 *   or stale session token): `agent:unidentified`. Those are shared by every
 *   agent, so they prove "an agent", not which one: it may be the assigned
 *   session, and its rejection is not handed back.
 * - No credential and no mark (a coordinator's curl, a script):
 *   `agent:unknown`. Agents reach the board with their credentials, so this
 *   is someone else, and its rejection is handed back.
 *
 * Why the id matters: `pendingReopen` hands a rejection back to the assigned
 * session unless that session wrote it. Without the id the assigned agent's
 * own reject came back to it after every restart, a loop.
 */
export function resolveRequestSigner(req: Request, db: Database | null | undefined, home: string = topicsHome()): RequestSigner {
  const sessionId = db ? topicIdForSessionToken(req, db, home) : null;
  if (sessionId) return { kind: "agent", author: agentAuthor(sessionId) };
  const interfaceMark = req.headers.get("X-Topics-Action-Origin") === "interface";
  const credential = carriesAgentCredential(req.headers) || !!req.headers.get(SESSION_TOKEN_HEADER)?.trim();
  if (credential) return { kind: "agent", author: agentAuthor(UNIDENTIFIED_AGENT_ID) };
  if (interfaceMark) return { kind: "human", author: PERSON_SIGNER };
  return { kind: "agent", author: agentAuthor(UNKNOWN_AGENT_ID) };
}

/**
 * Which topic the presented session token speaks for. The request names its
 * session key in a header; the server checks ONE HMAC against it and reads the
 * topic with one indexed query. A token without its key, or with another
 * session's key, identifies nobody: it falls to `agent:unidentified`.
 * No scan of the topics and no cache, so an unknown token costs one HMAC.
 */
function topicIdForSessionToken(req: Request, db: Database, home: string): string | null {
  const sessionKey = claimedSessionKey(req);
  if (!sessionKey || sessionProof(req, home, sessionKey) !== "valid") return null;
  try {
    const row = db.prepare("SELECT id FROM topics WHERE session_key = ? LIMIT 1").get(sessionKey) as { id: string } | null;
    return row?.id ?? null;
  } catch { return null; }
}
