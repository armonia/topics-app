/**
 * MOVE A CHAT (card 43ff321b): under another chat, into another project, or
 * back on its own. One gesture for the menu, the sidebar drag and the agents'
 * `move_chat` tool, answered here once.
 *
 * WHY. A chat opened by hand could not be placed under another one: a
 * coordinator read it and wrote to it only from outside (`read_chat_messages`,
 * `send_chat_message`), never heard its results at the end of a turn, and did
 * not see it under itself in the sidebar. Only the chat that spawned a child
 * could do that.
 *
 * HOW. Under a chat, the moved chat gets the row a native child has
 * (`subagents`, runtime `topics`), marked adopted: the parent hears each turn
 * it ends exactly as from a spawned child, and writes to it with
 * `send_to_agent`. A chat that already is a child (spawned or adopted) just
 * changes parent. Back on its own, the row goes: the chat, its messages, its
 * session key and any card pointing at it are never touched.
 *
 * WHO. A person moves any chat. An agent moves only what is its own (itself or
 * a chat below it) to a place that is its own, unless a person granted its
 * session the right to move chats (`chat_move_grants`). Anything else is a 403.
 * No session gets that right by its role, the coordinator included: a person
 * gives it, from the chat's menu.
 *
 * OPEN. A child is archived when its turn ends, and it can leave its parent
 * only once that turn ended: so a child moved out was always moved closed, and
 * nobody saw it where it was put. Leaving its parent, it is the person's chat:
 * it opens again and is listed in its project though no tab holds it.
 *
 * ASKED INTO A PROJECT. A child placed in a registered project by name is that
 * project's row, its parent kept or not: only working in the folder, it was
 * archived at the end of its turn and the owner found nothing (29/12).
 *
 * UNDO. Every answer carries the move that puts the chat back where it was.
 */
import type { Database } from "bun:sqlite";
import type { Topic } from "../types";
import { effectivePolicies, widenedChats } from "./permission-policy";
import {
  adoptChat, getSubagent, getSubagentBySessionKey, pendingResultsOf, releaseSubagentRow, reparentSubagent,
} from "./subagent-store";
import { listIfOnlyProjectChat } from "./project-listing";

type Db = Pick<Database, "query" | "run">;

export type { ChatDestination } from "../../shared/chat-move";
import type { ChatDestination } from "../../shared/chat-move";

/** Who asks. An agent is named by its own session key, the one its tools carry. */
export type MoveActor = { kind: "person"; label: string } | { kind: "agent"; sessionKey: string };

export type MoveAnswer =
  | { ok: true; topic: Topic; undo: ChatDestination; changed: boolean }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; code: string };

export interface ChatMoveDeps {
  db: Db;
  getTopicById(id: string): Topic | null;
  topicIdsInProject(projectPath: string): string[];
  getTopicBySessionKey(sessionKey: string): Topic | null;
  /** Persist a topic whose project changed. */
  saveTopic(topic: Topic): void;
  /** Open an archived chat again, through the same door as the unarchive (`reopenTopicFully`). */
  reopen(topicId: string): void;
  /** Tell every window the topic changed, re-read with its new placement. */
  announce(topicId: string): void;
  /** The global coordinator's session: it stays a top-level chat and is never moved. */
  isGlobalCoordinator(sessionKey: string): boolean;
  /** The working folder of a chat, for the row of a chat adopted with no project. */
  cwdOf(topic: Topic): string;
}

// ── Grants ───────────────────────────────────────────────────────────────────

/** Did a person allow this session to move chats that are not its own? False on a database without the table. */
export function hasMoveGrant(db: Db, sessionKey: string): boolean {
  try {
    return db.query("SELECT 1 FROM chat_move_grants WHERE session_key = ? LIMIT 1").get(sessionKey) != null;
  } catch {
    return false;
  }
}

/** Give or take back that right. Only a person's request reaches this (the route refuses an agent credential). */
export function setMoveGrant(db: Db, sessionKey: string, granted: boolean, by: string, at = new Date().toISOString()): void {
  if (granted) db.run("INSERT OR REPLACE INTO chat_move_grants (session_key, granted_by, granted_at) VALUES (?, ?, ?)", [sessionKey, by, at]);
  else db.run("DELETE FROM chat_move_grants WHERE session_key = ?", [sessionKey]);
}

// ── The tree ─────────────────────────────────────────────────────────────────

/** The parent of a session in the tree of children, adopted ones included; null at the top. */
function parentOf(db: Db, sessionKey: string): string | null {
  const row = getSubagent(db, sessionKey) ?? getSubagentBySessionKey(db, sessionKey);
  return row?.parentSessionKey || null;
}

/** Is `sessionKey` the session `root` or a session somewhere below it? */
export function isWithin(db: Db, sessionKey: string, root: string): boolean {
  const seen = new Set<string>();
  for (let key: string | null = sessionKey; key && !seen.has(key); key = parentOf(db, key)) {
    if (key === root) return true;
    seen.add(key);
  }
  return false;
}

/** Where the chat is now, said as the destination that would put it back there. */
export function placementOf(db: Db, topic: Topic): Required<ChatDestination> {
  return { parent: getSubagentBySessionKey(db, topic.sessionKey)?.parentSessionKey ?? null, projectPath: topic.projectPath ?? null };
}

/** Is this folder a live row of `projects`? */
function isLiveProject(db: Db, path: string): boolean {
  return db.query("SELECT 1 FROM projects WHERE path = ? AND archived = 0 LIMIT 1").get(path) != null;
}

// ── The move ─────────────────────────────────────────────────────────────────

const refuse = (status: 400 | 403 | 404 | 409, code: string, error: string): MoveAnswer => ({ ok: false, status, code, error });

/** A parent named by a session key or by a topic id. */
function resolveParent(deps: ChatMoveDeps, ref: string): Topic | null {
  return deps.getTopicBySessionKey(ref) ?? deps.getTopicById(ref);
}

/**
 * Why `actor` may not make this move, or null. A person may make any move, and
 * so may an agent a person granted it to. Any other agent only moves a chat
 * that is its own (itself or below it) to a parent that is its own.
 */
export function moveRefusal(db: Db, actor: MoveActor, chat: Topic, parentKey: string | null | undefined): MoveAnswer | null {
  if (actor.kind === "person") return null;
  const caller = actor.sessionKey;
  if (hasMoveGrant(db, caller)) return null;
  if (!isWithin(db, chat.sessionKey, caller)) {
    return refuse(403, "chat_move_forbidden", `this chat is not yours to move: only a chat you spawned or adopted (or this chat itself) can be moved without a person's permission`);
  }
  if (parentKey && !isWithin(db, parentKey, caller)) {
    return refuse(403, "chat_move_forbidden", `you can place a chat only under yourself or a chat below you without a person's permission`);
  }
  return null;
}

export function moveChat(deps: ChatMoveDeps, actor: MoveActor, topicId: string, to: ChatDestination, opts: { mayWiden?: boolean } = {}): MoveAnswer {
  const { db } = deps;
  const chat = deps.getTopicById(topicId) ?? deps.getTopicBySessionKey(topicId);
  if (!chat) return refuse(404, "chat_not_found", `chat ${topicId} not found`);
  if (to.parent === undefined && to.projectPath === undefined) return refuse(400, "no_destination", "say where: a parent chat, a project, or neither (stand alone)");
  if (deps.isGlobalCoordinator(chat.sessionKey)) {
    return refuse(403, "orchestrator_topic_invariant", "the global coordinator stays a top-level chat: it cannot be moved");
  }

  // A project move takes the chat out from under its parent unless told otherwise: it is shown there.
  const wantParent: string | null | undefined = to.parent !== undefined ? to.parent : to.projectPath !== undefined ? null : undefined;
  let parent: Topic | null = null;
  if (wantParent) {
    parent = resolveParent(deps, wantParent);
    if (!parent) return refuse(404, "parent_not_found", `parent chat ${wantParent} not found`);
    if (parent.id === chat.id) return refuse(400, "own_parent", "a chat cannot be placed under itself");
    if (isWithin(db, parent.sessionKey, chat.sessionKey)) return refuse(400, "circular", "a chat cannot be placed under a chat that is below it");
    // Staying under the parent it has asks nothing of that parent, closed or not.
    if (parent.archived && placementOf(db, chat).parent !== parent.sessionKey) return refuse(409, "parent_archived", `the chat "${parent.name}" is archived: restore it before placing chats under it`);
  }

  const refusal = moveRefusal(db, actor, chat, parent?.sessionKey ?? wantParent);
  if (refusal) return refusal;

  const before = placementOf(db, chat);
  const row = getSubagentBySessionKey(db, chat.sessionKey);
  const parentKey = wantParent === undefined ? undefined : parent?.sessionKey ?? null;
  const parentChanges = parentKey !== undefined && parentKey !== before.parent;

  const projectChanges = to.projectPath !== undefined && (to.projectPath ?? null) !== before.projectPath;
  // A new project can hand the chat a looser policy than the one it had: only a verified person may do that.
  if (projectChanges && !opts.mayWiden) {
    const row = { id: chat.id, permission_policy: chat.permissionPolicy ?? null };
    const was = effectivePolicies(db as never, [{ ...row, project_path: chat.projectPath ?? null }]);
    const now = effectivePolicies(db as never, [{ ...row, project_path: to.projectPath ?? null }]);
    if (widenedChats(was, now).length > 0) {
      return refuse(403, "person_only", "moving this chat would loosen its permissions: only a verified person can do that");
    }
  }

  // Standing alone, the row goes: a turn at work or a result on its way to the
  // parent would be lost with it. Said, not done.
  if (parentChanges && parentKey === null && row) {
    if (row.state === "running") return refuse(409, "chat_at_work", `"${chat.name}" is working on a turn for its parent: detach it when the turn ends`);
    if (pendingResultsOf(db, row.id).length > 0) return refuse(409, "results_pending", `"${chat.name}" has a result its parent has not read yet: detach it once it is delivered`);
  }

  const by = actor.kind === "person" ? actor.label : actor.sessionKey;
  if (parentChanges) {
    if (parentKey === null) releaseSubagentRow(db, row!.id);
    else if (row) reparentSubagent(db, row.id, parentKey);
    else if (!adoptChat(db, { id: chat.id, sessionKey: chat.sessionKey, parentSessionKey: parentKey, name: chat.name, cwd: deps.cwdOf(chat), adoptedBy: by })) {
      return refuse(409, "adopt_failed", `"${chat.name}" could not be placed under "${parent!.name}"`);
    }
  }

  const leavesParent = parentChanges && parentKey === null;
  // Only a child's chat: one that was nobody's child was archived on purpose, and stays so.
  if (leavesParent && chat.archived) deps.reopen(chat.id);
  const asked = !!row && !chat.listed && !chat.archived && !chat.standalone && !!to.projectPath && isLiveProject(db, to.projectPath);
  if (projectChanges || leavesParent || asked) {
    const fresh = deps.getTopicById(chat.id) ?? chat;
    const projectPath = projectChanges ? to.projectPath ?? undefined : fresh.projectPath;
    const next: Topic = {
      ...fresh, projectPath,
      ...(leavesParent || asked ? { listed: true } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (projectChanges) listIfOnlyProjectChat(deps, next);
    deps.saveTopic(next);
  }

  const changed = parentChanges || projectChanges || asked;
  if (changed) deps.announce(chat.id);
  const undo: ChatDestination = {};
  if (parentChanges) undo.parent = before.parent;
  if (projectChanges) undo.projectPath = before.projectPath;
  return { ok: true, topic: deps.getTopicById(chat.id) ?? chat, undo, changed };
}

