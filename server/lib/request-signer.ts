import type { Database } from "bun:sqlite";
import { agentAuthor, UNKNOWN_AGENT_ID } from "../../shared/comment-author";
import { carriesAgentCredential } from "../services/visual-ok-gate";
import { topicsHome } from "../services/daemon-state";
import { mintSessionToken, SESSION_TOKEN_HEADER } from "./session-token";

/** The signature a person writes with: `by`, `author`, the status row. */
export const PERSON_SIGNER = "user";

export type RequestSigner =
  | { kind: "human"; author: typeof PERSON_SIGNER }
  | { kind: "agent"; author: string };

const TOKEN_RE = /^[0-9a-f]{64}$/i;

/**
 * THE ONE PLACE that decides who signs a write on the board routes (status
 * moves, review approve/reject, comments, attachments, land). Permissions do
 * not come from here: `actor: "human"` stays the gate.
 *
 * - Interface mark and no credential: the person, `user`.
 * - A session token that belongs to a known session: `agent:<topic id>`, the
 *   id read off the credential, never off the body (a body can name anyone).
 * - Any other credential (daemon token, `x-agent-token`, a foreign or stale
 *   session token) or no mark at all: `agent:unknown`. The daemon token is
 *   shared by every bridge, so it proves "an agent", not which one.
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
  if (interfaceMark && !credential) return { kind: "human", author: PERSON_SIGNER };
  return { kind: "agent", author: agentAuthor(UNKNOWN_AGENT_ID) };
}

/**
 * Which topic the presented session token was minted for. The token is an HMAC
 * of the session key, so it cannot be read backwards: the known sessions are
 * minted and compared. A miss rescans once, a session born since the last scan.
 */
const tokenToTopic = new Map<string, string>();
function topicIdForSessionToken(req: Request, db: Database, home: string): string | null {
  const token = req.headers.get(SESSION_TOKEN_HEADER)?.trim().toLowerCase() ?? "";
  if (!TOKEN_RE.test(token)) return null;
  const key = `${home}\0${token}`;
  const cached = tokenToTopic.get(key);
  if (cached) return cached;
  let rows: Array<{ id: string; session_key: string | null }> = [];
  try { rows = db.prepare("SELECT id, session_key FROM topics WHERE session_key IS NOT NULL").all() as typeof rows; }
  catch { return null; }
  for (const r of rows) {
    if (!r.session_key) continue;
    const minted = mintSessionToken(home, r.session_key);
    tokenToTopic.set(`${home}\0${minted}`, r.id);
  }
  return tokenToTopic.get(key) ?? null;
}
