/**
 * DELETE A CHAT FOREVER: messages, reasoning, tool calls, attachments, voice
 * notes, screenshots, chat memory, engine transcripts and search entries.
 *
 * ORDER IS THE CONTRACT. What lives on disk goes first, and the database rows
 * only when every piece of it is gone: a failure leaves a chat that is still
 * listed, says which piece would not go, and can be deleted again. It is never
 * reported «deleted» half done.
 *
 * IN DOUBT THE FILE STAYS. What leaves the disk goes to the system's Trash where
 * there is one, and each file is checked again against what was written since the
 * scan began, right before it goes.
 *
 * A person's gesture only (routes/delete-chat.ts): no agent tool, no sweep and
 * no scheduled job calls this.
 */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Topic } from "../types";
import { forgetSubject } from "../attention/store";
import { dropResourceGrants } from "../lib/grants-query";
import { topicSubject } from "../../shared/attention";
import type { MemoryStore } from "../memory/stores";
import { collectChatFiles, type ChatFileRoots, type ChatScan } from "../lib/chat-files";
import { chatMemoryCards, removeMemoryCard, type ChatMemoryCards } from "../lib/chat-memory-cards";
import type { TrashResult } from "../lib/trash";
import { removeTranscripts, transcriptPaths, unreachableEngines, type EngineSession, type TranscriptHomes } from "../lib/chat-transcripts";
import type { DeletionFailure, DeletionOutcome, DeletionPart } from "../../shared/delete-chat";

export interface DeleteChatDeps {
  db: Database;
  roots: ChatFileRoots;
  /** `<state>/memory`, one `<topicId>.md` per chat. */
  topicMemoryDir: string;
  /** The legacy gateway transcripts folder (`sessions.json` plus one `.jsonl` each), searched by ⌘K. */
  legacySessionsDir: string;
  /** The legacy per-chat message file, when this chat still has one. */
  legacyMessagesFile: (sessionKey: string) => string;
  sessionTokenFile: (sessionKey: string) => string;
  transcripts: TranscriptHomes;
  memoryStores: () => MemoryStore[];
  /** The auto-memory folder of the chat's working directory. */
  memoryHome: (topic: Topic) => string | null;
  browserContextOf: (topic: Topic) => string | null;
  turnRunning: (sessionKey: string) => boolean;
  /** The system's Trash, or null where this machine has none: then a removal is for good. */
  trash: ((path: string) => Promise<TrashResult>) | null;
  /** Stops the turn, the chat's commands and its engine process. */
  stopWork: (topic: Topic) => Promise<void>;
  /** Closes the chat for every window, as archiving does (tabs, unread, asks). */
  closeChat: (topicId: string) => { purgeError?: string };
  /** Drops what only lives in the server's memory (context snapshots, checkpoints). */
  forget: (topic: Topic) => Promise<void>;
}

const CHILDREN_SQL = `
  SELECT session_key FROM subagents WHERE parent_session_key = $key AND session_key IS NOT NULL
  UNION SELECT session_key FROM topics WHERE parent_id = $id
  UNION SELECT session_key FROM chat_forks WHERE parent_topic_id = $id`;

function childChats(db: Database, topic: Topic): number {
  return (db.query(CHILDREN_SQL).all({ $key: topic.sessionKey, $id: topic.id }) as unknown[]).length;
}

/** Every engine session this chat had, leaving out an id another chat also recorded. */
export function chatEngineSessions(db: Database, sessionKey: string): EngineSession[] {
  const rows = db.query(
    `SELECT engine, session_id AS sessionId FROM engine_session_log WHERE session_key = $key
     UNION SELECT 'claude-code', claude_session_id FROM subagents
       WHERE parent_session_key = $key AND session_key IS NULL AND runtime = 'claude-code' AND claude_session_id IS NOT NULL
     UNION SELECT 'claude-code', branch_ref FROM chat_forks WHERE session_key = $key AND runtime = 'claude-cli' AND branch_ref IS NOT NULL`,
  ).all({ $key: sessionKey }) as EngineSession[];
  const jsonl = (db.query("SELECT jsonl_path AS path FROM claude_code_sessions WHERE session_key = ? AND jsonl_path IS NOT NULL").get(sessionKey) as { path: string } | null)?.path;
  if (jsonl) rows.push({ engine: "claude-code", sessionId: basename(jsonl, ".jsonl") });
  const elsewhere = db.query("SELECT 1 FROM engine_session_log WHERE session_id = ? AND session_key != ? LIMIT 1");
  const seen = new Set<string>();
  return rows.filter((r) => {
    const id = `${r.engine}:${r.sessionId}`;
    if (seen.has(id) || elsewhere.get(r.sessionId, sessionKey)) return false;
    seen.add(id);
    return true;
  });
}

function memoryCardsOf(deps: DeleteChatDeps, topic: Topic, sessions: EngineSession[]): ChatMemoryCards {
  return chatMemoryCards(deps.memoryStores(), new Set(sessions.map((s) => s.sessionId)), deps.memoryHome(topic));
}

/**
 * Sub-agents with no chat of their own: their row and transcript go with the
 * parent, so one still at work stops the deletion.
 */
export function chatSubagents(db: Database, sessionKey: string): { total: number; running: number } {
  return db.query(
    `SELECT COUNT(*) AS total, COALESCE(SUM(state = 'running'), 0) AS running
     FROM subagents WHERE parent_session_key = ? AND session_key IS NULL`,
  ).get(sessionKey) as { total: number; running: number };
}

/** Cards of this chat that are not closed yet. */
const OPEN_CARDS_SQL = `
  SELECT text FROM tasks WHERE status != 'done' AND COALESCE(archived, 0) = 0 AND (
    assigned_topic_id = $id OR topic_id = $id OR chat_id = $id
    OR id IN (SELECT task_id FROM task_attempts WHERE topic_id = $id AND state = 'running')
  ) ORDER BY created_at`;

export interface DeletionSurvey {
  messages: number;
  openCards: string[];
  childChats: number;
  turnRunning: boolean;
  subagents: number;
  runningSubagents: number;
  trash: boolean;
  cards: ChatMemoryCards;
  unreachableEngines: string[];
}

export function surveyChatFiles(deps: DeleteChatDeps, topic: Topic): Promise<ChatScan> {
  return collectChatFiles(deps.db, deps.roots, { topicId: topic.id, sessionKey: topic.sessionKey, browserContextId: deps.browserContextOf(topic) });
}

/** Everything the confirmation says at once: nothing here reads the whole database. */
export function surveyChatDeletion(deps: DeleteChatDeps, topic: Topic): DeletionSurvey {
  const sessions = chatEngineSessions(deps.db, topic.sessionKey);
  return {
    messages: (deps.db.query("SELECT COUNT(*) AS n FROM messages WHERE session_key = ?").get(topic.sessionKey) as { n: number }).n,
    openCards: (deps.db.query(OPEN_CARDS_SQL).all({ $id: topic.id }) as Array<{ text: string }>).map((c) => c.text),
    childChats: childChats(deps.db, topic),
    turnRunning: deps.turnRunning(topic.sessionKey),
    subagents: chatSubagents(deps.db, topic.sessionKey).total,
    runningSubagents: chatSubagents(deps.db, topic.sessionKey).running,
    trash: deps.trash !== null,
    cards: memoryCardsOf(deps, topic, sessions),
    unreachableEngines: unreachableEngines(sessions),
  };
}

/** To the Trash where there is one, never `rm` instead of it. A link goes, never its target. */
async function discard(trash: DeleteChatDeps["trash"], path: string): Promise<void> {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  if (!trash) return rmSync(path, { recursive: true, force: true });
  const moved = await trash(path);
  if (!moved.ok) throw new Error(moved.error ?? `not moved to the Trash: ${path}`);
}

/** Every one is tried: one that will not go does not keep the others. `keep` is asked right before each. */
async function removeFiles(trash: DeleteChatDeps["trash"], paths: readonly string[], keep: (path: string) => boolean = () => false): Promise<string[]> {
  let first: unknown;
  const kept: string[] = [];
  for (const path of paths) {
    try {
      if (keep(path)) kept.push(path);
      else await discard(trash, path);
    } catch (err) { first ??= err; }
  }
  const left = paths.find((p) => !kept.includes(p) && existsSync(p));
  if (left || first) throw new Error(`still on disk: ${left ?? (first as Error).message}`, { cause: first });
  return kept;
}

/** Drops the folders a removal left empty, the chat's context folder included. */
function removeEmptyFolders(dir: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyFolders(join(dir, entry.name));
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

/** ⌘K still reads the legacy gateway transcripts: the chat's entry and files go. Says whether there was one. */
async function removeLegacySearchEntry(trash: DeleteChatDeps["trash"], dir: string, sessionKey: string): Promise<boolean> {
  const store = join(dir, "sessions.json");
  if (!existsSync(store)) return false;
  const entries = JSON.parse(readFileSync(store, "utf8")) as Record<string, { sessionId?: unknown }>;
  const id = entries[sessionKey]?.sessionId;
  if (!(sessionKey in entries)) return false;
  if (typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id)) await removeFiles(trash, [join(dir, `${id}.jsonl`), join(dir, `${id}.jsonl.gz`)]);
  delete entries[sessionKey];
  const tmp = `${store}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2));
  renameSync(tmp, store);
  return true;
}

/** Tables holding rows of one chat, keyed by its session key. */
const BY_SESSION_KEY = [
  "messages", "active_branches", "activity_log", "agent_sessions", "card_outcome_told", "channel_recalls",
  "chat_move_grants", "chat_tool_limits", "chat_forks", "claude_code_sessions", "codex_sessions", "muse_sessions",
  "provider_sessions", "compaction_markers", "engine_session_log", "heartbeats", "mentions", "owed_answers",
  "local_waits", "pr_waits", "resend_counts", "session_context", "command_runs",
];

/** The same, keyed by topic id. */
const BY_TOPIC_ID = [
  "agent_assignments", "chat_close_declarations", "compaction_markers", "memory", "open_questions", "system_chats",
  "topic_context_files", "topic_disabled_sources", "topic_goals", "topic_pinned_messages", "unread",
];

/** A card outlives the chat it points at: the link goes, the card stays. */
const UNLINK: Array<[table: string, column: string]> = [
  ["tasks", "assigned_topic_id"], ["tasks", "created_by_topic_id"], ["tasks", "origin_topic_id"],
  ["tasks", "channel_topic_id"], ["tasks", "topic_id"], ["tasks", "chat_id"], ["task_attempts", "topic_id"],
  ["terminal_sessions", "topic_id"],
];

/** The rows of the chat, in one transaction, with the freed pages zeroed so the text does not linger in the file. */
function removeRows(db: Database, topic: Topic): void {
  const key = topic.sessionKey;
  const id = topic.id;
  const secure = (db.query("PRAGMA secure_delete").get() as { secure_delete: number }).secure_delete;
  db.run("PRAGMA secure_delete = ON");
  try {
    db.transaction(() => {
      // A fork not started yet would resume this chat's transcript, which is gone: it starts from its own copy.
      db.run("DELETE FROM chat_forks WHERE parent_topic_id = ?", [id]);
      for (const [table, column] of UNLINK) db.run(`UPDATE ${table} SET ${column} = NULL WHERE ${column} = ?`, [id]);
      for (const table of ["subagent_reported_turns", "subagent_started_turns", "subagent_remote_spend"]) {
        db.run(`DELETE FROM ${table} WHERE subagent_id IN (SELECT id FROM subagents WHERE parent_session_key = ?1 OR session_key = ?1)`, [key]);
      }
      // The children stay, on their own: only the link goes.
      db.run("DELETE FROM subagents WHERE parent_session_key = ?1 OR session_key = ?1", [key]);
      db.run("DELETE FROM subagent_cap_raise WHERE parent_session_key = ?", [key]);
      db.run("DELETE FROM handoffs WHERE from_session = ?1 OR to_session = ?1", [key]);
      db.run("DELETE FROM chat_close_handoffs WHERE from_topic_id = ?1 OR to_topic_id = ?1", [id]);
      // The spend stays counted; nothing in it names the chat any more.
      db.run("UPDATE usage_records SET topic_id = NULL, label = NULL, session_key = 'deleted' WHERE session_key = ?", [key]);
      // What still pointed at the chat by name: a wait would wake it, a grant would only say where it came from.
      db.run("DELETE FROM mail_waits WHERE owner_kind = 'chat' AND owner_id = ?", [key]);
      db.run("UPDATE terminal_sessions SET parent_session_key = NULL WHERE parent_session_key = ?", [key]);
      db.run("UPDATE tool_grants SET created_by_session = NULL WHERE created_by_session = ?", [key]);
      db.run("UPDATE project_tool_grants SET created_by_session = NULL WHERE created_by_session = ?", [key]);
      for (const table of BY_SESSION_KEY) db.run(`DELETE FROM ${table} WHERE session_key = ?`, [key]);
      for (const table of BY_TOPIC_ID) db.run(`DELETE FROM ${table} WHERE topic_id = ?`, [id]);
      db.run("DELETE FROM topic_links WHERE source_id = ?1 OR target_id = ?1", [id]);
      db.run("DELETE FROM notification_log WHERE target_id = ?1 OR target_id = ?2", [id, key]);
      forgetSubject(topicSubject(id), db);
      dropResourceGrants(db, "topic", id);
      db.run("DELETE FROM share_links WHERE resource_type = 'topic' AND resource_id = ?", [id]);
      db.run("DELETE FROM retirements WHERE ref_id = ?", [id]);
      db.run("DELETE FROM ui_state WHERE instr(key, ?) > 0", [id]);
      db.run("INSERT OR REPLACE INTO deleted_chats (session_key, deleted_at) VALUES (?, ?)", [key, new Date().toISOString()]);
      db.run("DELETE FROM topics WHERE id = ?", [id]);
    })();
  } finally {
    db.run(`PRAGMA secure_delete = ${secure}`);
  }
  // PASSIVE moves the zeroed pages into the file without waiting for anybody:
  // TRUNCATE would wait for Litestream's read lock and stop the server.
  try {
    db.run("PRAGMA wal_checkpoint(PASSIVE)");
  } catch (err) {
    console.warn(`[delete-chat] ${topic.id}: checkpoint:`, err);
  }
}

/**
 * From here to `endWatch`, triggers record every row written where a file can be
 * named. A watch left by a server that died is dropped by the next one.
 */
function beginWatch(db: Database): number {
  db.run("DELETE FROM chat_deletion_watch WHERE started_at < ?", [new Date(Date.now() - 3_600_000).toISOString()]);
  return Number(db.run("INSERT INTO chat_deletion_watch (started_at) VALUES (?)", [new Date().toISOString()]).lastInsertRowid);
}

function endWatch(db: Database, id: number): void {
  db.run("DELETE FROM chat_deletion_watch WHERE id = ?", [id]);
  db.run("DELETE FROM chat_deletion_touched WHERE NOT EXISTS (SELECT 1 FROM chat_deletion_watch)");
}

export interface DeleteChatOptions {
  /** The cards the person ticked. Only ones born from this chat are honoured. */
  cards: ReadonlyArray<{ storeId: string; file: string }>;
  /** The files the confirmation listed: no other one is removed. */
  files: ReadonlySet<string>;
}

/** The parts in the order they are removed: the database last. */
const ORDER: readonly DeletionPart[] = ["memoryCards", "files", "transcript", "memory", "search", "database"];

export async function deleteChatForever(deps: DeleteChatDeps, topic: Topic, options: DeleteChatOptions): Promise<{ ok: true } | ({ ok: false } & DeletionOutcome)> {
  const failures: DeletionFailure[] = [];
  const removed: DeletionPart[] = [];
  let archived = false;
  const fail = (part: DeletionPart, err: unknown): DeletionFailure => ({ part, detail: err instanceof Error ? err.message : String(err) });
  const outcome = () => ({
    ok: false as const, failures, removed, archived,
    // A turn that would not stop means nothing was tried; past it, only the database waits for the rest.
    remaining: failures.some((f) => f.part === "turn")
      ? [...ORDER]
      : ORDER.filter((p) => p === "database" && !failures.some((f) => f.part === p)),
  });

  try {
    await deps.stopWork(topic);
    if (deps.turnRunning(topic.sessionKey)) throw new Error("the running turn did not stop");
    // One born while the turn was stopping: the route refused those there before.
    if (chatSubagents(deps.db, topic.sessionKey).running) throw new Error("a sub-agent of this chat is still working");
  } catch (err) {
    failures.push(fail("turn", err));
    return outcome();
  }

  const sessions = chatEngineSessions(deps.db, topic.sessionKey);
  /** `run` says whether there was something of this part to remove. */
  const step = async (part: DeletionPart, run: () => boolean | Promise<boolean>) => {
    try {
      if (await run()) removed.push(part);
    } catch (err) {
      console.error(`[delete-chat] ${topic.id}: ${part} would not go:`, err);
      failures.push(fail(part, err));
    }
  };

  // Read before anything goes: the cards are told apart by the sessions, the files by the messages.
  const wanted = new Set(options.cards.map((c) => `${c.storeId}\n${c.file}`));
  await step("memoryCards", async () => {
    if (!wanted.size) return false;
    const born = memoryCardsOf(deps, topic, sessions).cards.filter((c) => wanted.has(`${c.storeId}\n${c.file}`));
    const stores = deps.memoryStores();
    for (const card of born) {
      const store = stores.find((s) => s.id === card.storeId);
      if (store) await removeMemoryCard(store, card.file, (path) => removeFiles(deps.trash, [path]));
    }
    return born.length > 0;
  });
  let going: string[] = [];
  const watch = beginWatch(deps.db);
  try {
    await step("files", async () => {
      const found = await surveyChatFiles(deps, topic);
      going = found.own.filter((p) => options.files.has(p));
      const kept = await removeFiles(deps.trash, going, (p) => found.recheck().has(p));
      going = going.filter((p) => !kept.includes(p));
      removeEmptyFolders(join(deps.roots.contextDir, topic.id));
      return going.length > 0;
    });
  } finally {
    endWatch(deps.db, watch);
  }
  const filesFailure = failures.find((f) => f.part === "files");
  if (filesFailure && going.length) {
    filesFailure.total = going.length;
    filesFailure.gone = going.filter((p) => !existsSync(p)).length;
  }
  await step("transcript", async () => {
    const had = transcriptPaths(deps.transcripts, sessions).length > 0;
    await removeTranscripts(deps.transcripts, sessions, (path) => discard(deps.trash, path));
    return had;
  });
  await step("memory", async () => {
    const path = join(deps.topicMemoryDir, `${topic.id}.md`);
    const had = existsSync(path);
    await removeFiles(deps.trash, [path]);
    return had;
  });
  await step("search", async () => {
    const entry = await removeLegacySearchEntry(deps.trash, deps.legacySessionsDir, topic.sessionKey);
    const messages = deps.legacyMessagesFile(topic.sessionKey);
    const token = deps.sessionTokenFile(topic.sessionKey);
    const had = entry || existsSync(messages) || existsSync(token);
    await removeFiles(deps.trash, [messages]);
    // A secret, not something to restore: never to the Trash.
    await removeFiles(null, [token]);
    return had;
  });
  if (failures.length) return outcome();

  await step("database", async () => {
    const closed = deps.closeChat(topic.id);
    if (closed.purgeError) throw new Error(closed.purgeError);
    archived = true;
    await deps.forget(topic);
    removeRows(deps.db, topic);
    return true;
  });
  return failures.length ? outcome() : { ok: true };
}
