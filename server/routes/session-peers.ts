/**
 * THE OTHER END OF A MESSAGE BETWEEN SESSIONS (CHAT-AGENTMSG-04).
 *
 * `GET /api/session-peers?topics=…&agents=…`: what each end is today, so a row
 * never offers a link to a chat that is gone. An id nothing answers for is
 * `null`: gone, said as such.
 *
 * `GET /api/session-peers/received?from=…&to=…&text=…`: the rows chat `from`
 * wrote in chat `to`, newest first, so a message opens on the exact row it
 * became. Read from the route the server stored, on click, instead of being
 * put in the send tool's answer, which the model would pay to read every time.
 */
import type { Database } from "bun:sqlite";
import type { AppContext, ContentBlock, RouteHandler } from "../types";
import type { ReceivedRow, SessionPeer } from "../../shared/session-message";
import { decodeCol } from "../../shared/message-blob";

const MAX_IDS = 200;
const MAX_ROWS = 200;
/** How much of the text tells two messages of the same turn apart. */
const TEXT_PREFIX = 200;

const idsOf = (v: string | null): string[] => [...new Set((v ?? "").split(",").filter(Boolean))].slice(0, MAX_IDS);

function peersByTopic(db: Database, ids: string[]): Record<string, SessionPeer | null> {
  const out: Record<string, SessionPeer | null> = Object.fromEntries(ids.map((id) => [id, null]));
  if (!ids.length) return out;
  const rows = db.query(`SELECT id, name, project_path, archived FROM topics WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ id: string; name: string; project_path: string | null; archived: number }>;
  for (const r of rows) {
    out[r.id] = { topicId: r.id, name: r.name, archived: r.archived === 1, ...(r.project_path ? { projectPath: r.project_path } : {}) };
  }
  return out;
}

/** A sub-agent by its id: the name its parent gave it, and its chat when it has one. */
function peersByAgent(db: Database, ids: string[]): Record<string, SessionPeer | null> {
  const out: Record<string, SessionPeer | null> = Object.fromEntries(ids.map((id) => [id, null]));
  if (!ids.length) return out;
  const rows = db.query(
    `SELECT s.id, s.name, t.id AS topic_id, t.project_path, t.archived FROM subagents s
       LEFT JOIN topics t ON t.session_key = s.session_key WHERE s.id IN (${ids.map(() => "?").join(",")})`,
  ).all(...ids) as Array<{ id: string; name: string; topic_id: string | null; project_path: string | null; archived: number | null }>;
  for (const r of rows) {
    out[r.id] = {
      name: r.name, archived: r.archived === 1,
      ...(r.topic_id ? { topicId: r.topic_id } : {}), ...(r.project_path ? { projectPath: r.project_path } : {}),
    };
  }
  return out;
}

function receivedRows(db: Database, from: string, to: string, text: string): ReceivedRow[] {
  const prefix = text.trim().slice(0, TEXT_PREFIX);
  const rows = db.query(
    `SELECT m.id, m.blocks, m.timestamp, trim(m.content) AS content FROM messages m JOIN topics t ON t.session_key = m.session_key
      WHERE t.id = ?1 AND m.role = 'user' AND typeof(m.blocks) = 'text' AND instr(m.blocks, ?2) > 0
      ORDER BY m.sort_order DESC LIMIT ${MAX_ROWS}`,
  ).all(to, JSON.stringify(from)) as Array<{ id: string; blocks: string; timestamp: string; content: string }>;
  return rows.flatMap((r) => {
    const blocks = JSON.parse(decodeCol(r.blocks) ?? "[]") as ContentBlock[];
    const route = blocks.map((b) => ("route" in b ? b.route : undefined)).find((x) => x?.from.topicId === from);
    if (!route) return [];
    return [{
      id: r.id, at: r.timestamp, sameText: !!prefix && r.content.startsWith(prefix),
      ...(route.sourceMessageId ? { sourceMessageId: route.sourceMessageId } : {}), ...(route.replyTo ? { replyTo: route.replyTo } : {}),
    }];
  });
}

export function createSessionPeersRouter(ctx: AppContext): RouteHandler {
  return async function sessionPeersRouter(_req: Request, url: URL, pathname: string, method: string): Promise<Response | null> {
    if (method !== "GET") return null;
    const q = url.searchParams;
    if (pathname === "/api/session-peers") {
      return ctx.json({ topics: peersByTopic(ctx.db, idsOf(q.get("topics"))), agents: peersByAgent(ctx.db, idsOf(q.get("agents"))) });
    }
    if (pathname === "/api/session-peers/received") {
      const from = q.get("from"), to = q.get("to");
      if (!from || !to) return ctx.json({ error: "from and to required" }, 400);
      return ctx.json({ rows: receivedRows(ctx.db, from, to, q.get("text") ?? "") });
    }
    return null;
  };
}
