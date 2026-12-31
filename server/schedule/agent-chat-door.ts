/**
 * The real chat door of the `agent` action (rules R15, R18, R20): the
 * `AgentChatDoor` over the tables a chat already lives in, so the engine never
 * imports the HTTP layer and never keeps a second record of a turn.
 *
 *  - `sent` / `finalText` read `messages` by the anti-duplicate key the route
 *    wrote on the job's row, then follow the boot resume's copies
 *    (`resend_counts.last_copy_id`, keyed by the first row) to the row whose
 *    answer is the turn's outcome;
 *  - a turn is open while the live registry says so, and also while an
 *    outage-cut answer is still owed a resume: that one has no live stream and
 *    no final text, and is counted as «in resume», never as «no outcome»
 *    (R18);
 *  - the chat is created and archived through callbacks the boot hands in
 *    (the topic store and the archive consequences), never from here.
 */
import type { Database } from "bun:sqlite";
import { decodeCol } from "../../shared/message-blob";
import type { ContentBlock } from "../types";
import { internalAbortRequest } from "../lib/abort-cause";
import { resendChainOf } from "../lib/resend-count";
import { FINESTRA_RIPRESA_MS, MAX_RESUME_ATTEMPTS, sessionHasOpenQuestion } from "../lib/ripresa-boot";
import type { AgentChatDoor } from "./agent-action";
import { chatIsLooser } from "./unsigned-start";

export interface AgentChatDoorDeps {
  db: Database;
  /** The chat route, the same one `lib/process-exit-wake.ts` is handed. */
  route: AgentChatDoor["route"];
  /** A turn is streaming or held open for this chat right now (the live registry). */
  turnLive(sessionKey: string): boolean;
  /** Creates a chat for a job's turn, without an initial message. Returns its session key. */
  createChat(input: { name: string; projectId: string | null; agentId?: string; unsignedStart: string | null }): string;
  /** Archives the chat with all the consequences a person's archiving has. */
  archiveChat(sessionKey: string): void;
  now?: () => number;
}

/** An answer an outage cut (no reason at all is a row the boot reopened): its turn is not over, the resume sweep owes it a copy. */
const isCut = (row: AssistantRow) => row.end_reason === null || row.end_reason === "cut-by-restart" || row.end_reason === "closed-outside";

interface AssistantRow { end_reason: string | null; content: unknown; blocks: unknown; latency_ms: number | null; ts: string }

export function createAgentChatDoor(deps: AgentChatDoorDeps): AgentChatDoor {
  const { db } = deps;
  const now = deps.now ?? Date.now;

  const userRowOf = (sessionKey: string, clientMessageId: string) =>
    db.query("SELECT id, rowid AS rid FROM messages WHERE session_key = ? AND client_message_id = ? AND role = 'user'")
      .get(sessionKey, clientMessageId) as { id: string; rid: number } | null;

  /** The row whose answer closes the turn: the last copy of the resume's chain, else the row itself. */
  function terminalRowOf(sessionKey: string, first: { id: string; rid: number }): number {
    const copy = db.query("SELECT last_copy_id FROM resend_counts WHERE session_key = ? AND message_id = ?")
      .get(sessionKey, first.id) as { last_copy_id: string | null } | null;
    if (!copy?.last_copy_id) return first.rid;
    const row = db.query("SELECT rowid AS rid FROM messages WHERE session_key = ? AND id = ?").get(sessionKey, copy.last_copy_id) as { rid: number } | null;
    return row?.rid ?? first.rid;
  }

  /**
   * The answer of the turn that starts at `rid`. A resume sends the same message
   * again on its own row, so the answers it cut stand before the good one, each
   * traced `ripreso` before the resend: the answer is the one after the last
   * trace, or that row while the resend has written nothing.
   */
  function answerAfter(sessionKey: string, rid: number): AssistantRow | null {
    const rows = db.query(`SELECT role, end_reason, content, blocks, latency_ms, timestamp AS ts FROM messages
      WHERE session_key = ? AND rowid > ? AND role IN ('user', 'assistant') ORDER BY rowid ASC LIMIT 64`)
      .all(sessionKey, rid) as Array<AssistantRow & { role: string }>;
    const answers: AssistantRow[] = [];
    for (const row of rows) {
      if (row.role === "assistant") answers.push(row);
      // The next message of the chat, not one that travelled with this turn.
      else if (answers.length > 0) break;
    }
    const traced = answers.findLastIndex((row) => hasBlock(row, "ripreso"));
    return (traced < 0 ? answers[0] : answers[traced + 1] ?? answers[traced]) ?? null;
  }

  function hasBlock(row: AssistantRow, kind: string): boolean {
    try {
      return (JSON.parse(decodeCol(row.blocks) ?? "[]") as Array<{ kind?: string }>).some((b) => b.kind === kind);
    } catch { return false; }
  }

  function textOf(row: AssistantRow): string {
    const content = decodeCol(row.content);
    if (content?.trim()) return content;
    try {
      const blocks = JSON.parse(decodeCol(row.blocks) ?? "[]") as ContentBlock[];
      return blocks.map((b) => (b as { kind?: string; text?: string }).kind === "text" ? (b as { text?: string }).text ?? "" : "").join("");
    } catch { return ""; }
  }

  function hasErrorBlock(row: AssistantRow): boolean {
    try {
      const blocks = JSON.parse(decodeCol(row.blocks) ?? "[]") as Array<{ kind?: string }>;
      return blocks.some((b) => b.kind === "error");
    } catch { return false; }
  }

  /** The cut answer still gets a resend: inside the window, and the chain has attempts left. */
  function resumeOwed(sessionKey: string, first: { id: string }, row: AssistantRow): boolean {
    const age = now() - Date.parse(row.ts);
    if (!(age < FINESTRA_RIPRESA_MS)) return false;
    const chain = resendChainOf(db, sessionKey, first.id);
    return (chain?.attempts ?? 0) < MAX_RESUME_ATTEMPTS;
  }

  /** The last user row of the chat and the answer after its chain: is that answer an outage cut the sweep still owes? */
  function cutAwaitingResume(sessionKey: string): boolean {
    const last = db.query("SELECT id, rowid AS rid FROM messages WHERE session_key = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1")
      .get(sessionKey) as { id: string; rid: number } | null;
    if (!last) return false;
    const row = answerAfter(sessionKey, terminalRowOf(sessionKey, last));
    return !!row && isCut(row) && resumeOwed(sessionKey, last, row);
  }

  return {
    route: deps.route,
    createChat: (job) => {
      const agentId = (job.action as { agentId?: string }).agentId;
      return deps.createChat({ name: job.name, projectId: job.projectId, unsignedStart: job.unsignedStart, ...(agentId ? { agentId } : {}) });
    },
    tooLoose: (sessionKey, job) => chatIsLooser(db, job.unsignedStart, sessionKey),
    turnOpen: (sessionKey) => deps.turnLive(sessionKey) || cutAwaitingResume(sessionKey),
    sent: (sessionKey, clientMessageId) => !!userRowOf(sessionKey, clientMessageId),
    finalText(sessionKey, clientMessageId) {
      const first = userRowOf(sessionKey, clientMessageId);
      if (!first) return undefined;
      const row = answerAfter(sessionKey, terminalRowOf(sessionKey, first));
      if (!row) return undefined;
      // A refusal, a max_tokens cut or an empty turn end as 'done' but carry a warning and an error block: no usable outcome.
      if (row.end_reason === "done") return hasErrorBlock(row) ? null : textOf(row);
      // A cut the resume has not picked up yet is «in resume», not «no outcome».
      if (isCut(row)) return resumeOwed(sessionKey, first, row) ? undefined : null;
      return null;
    },
    hasOpenQuestions: (sessionKey) => sessionHasOpenQuestion(db, sessionKey),
    archiveChat: (sessionKey) => deps.archiveChat(sessionKey),
    wasCut(sessionKey, clientMessageId) {
      const first = userRowOf(sessionKey, clientMessageId);
      const row = first ? answerAfter(sessionKey, terminalRowOf(sessionKey, first)) : null;
      return !!row && isCut(row);
    },
    // The duration cap (R19) stops the turn through the abort route: it kills the provider's process tree first, then the stream, and writes a machine cause.
    stopTurn(sessionKey) {
      const req = internalAbortRequest(sessionKey, "wall-clock");
      void Promise.resolve(deps.route(req, new URL(req.url), "/api/chat/abort", "POST")).catch(() => {});
    },
  };
}
