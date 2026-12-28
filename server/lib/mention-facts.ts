/**
 * What the server knows about the things a message cites with `@`, for whoever
 * wrote it: the half of the mention note (`shared/mention.ts`) that needs the
 * database. Mirrored in Rust (`native/server-shared/src/server/mention_facts.rs`).
 *
 * Two rules. A writer is told only about what they may see: a guest what they
 * were granted, a channel sender who is not the owner nothing. And a card of
 * another project, which `get_task` refuses to the chat's engine, travels with
 * its title, status and description, only in a message a person wrote.
 */
import type { Database } from "bun:sqlite";
import { closeSync, openSync, readSync } from "node:fs";
import { MENTION_MAX, mentionKey, mentionsIn, withMentionNote, type MentionFact, type MentionFacts, type MentionRef } from "../../shared/mention";
import { projectIdForPath, UNASSIGNED_PROJECT_ID } from "../services/tasks";
import { resolvePrincipals } from "./principals";
import { hasGrant } from "./grants-query";

export type MentionWriter =
  | { kind: "person" }
  | { kind: "guest"; deviceId: string }
  /** A channel sender who is not the owner: no grants, so nothing to see. */
  | { kind: "outsider" }
  /** The machine composed the message (a card's turn, an agent, a wake). */
  | { kind: "machine" };

export interface MentionChat {
  topicId?: string | null;
  projectPath?: string | null;
}

/** The board `get_task` serves this chat: its bound card's, else its folder's (`tasks-guards.ts`). */
function chatBoard(db: Database, chat: MentionChat): string {
  const bound = chat.topicId
    ? db.query("SELECT project_id FROM tasks WHERE assigned_topic_id = ? ORDER BY archived ASC, updated_at DESC LIMIT 1").get(chat.topicId) as { project_id: string | null } | null
    : null;
  return bound?.project_id ?? (chat.projectPath ? projectIdForPath(chat.projectPath) : UNASSIGNED_PROJECT_ID);
}

function guestMaySee(db: Database, deviceId: string, ref: MentionRef): boolean {
  if (ref.kind !== "chat" && ref.kind !== "task") return false;
  return hasGrant(db, resolvePrincipals(db, deviceId).list, ref.kind === "chat" ? "topic" : "task", ref.id);
}

/**
 * The guests who wrote this reference in a card comment. A turn the machine
 * composes carries those comments to the engine, so the guest is its writer.
 */
function guestsWhoWrote(db: Database, ref: MentionRef): string[] {
  const rows = db.query("SELECT DISTINCT author, content FROM task_comments WHERE author LIKE 'guest:%' AND instr(content, ?) > 0").all(ref.id) as { author: string; content: string }[];
  return rows.filter((row) => mentionsIn(row.content).some((m) => mentionKey(m) === mentionKey(ref))).map((row) => row.author.slice("guest:".length));
}

function cardElsewhere(db: Database, ref: MentionRef, board: string): MentionFact | undefined {
  const row = db.query("SELECT text, status, description, project_id, archived FROM tasks WHERE id = ?").get(ref.id) as
    { text: string; status: string; description: string | null; project_id: string; archived: number } | null;
  if (!row || row.project_id === board) return undefined;
  return { card: { title: row.text, status: row.archived ? `${row.status} (archived)` : row.status, description: row.description ?? "" } };
}

export function mentionFacts(db: Database, text: string, writer: MentionWriter, chat: MentionChat): MentionFacts {
  const facts: Record<string, MentionFact> = {};
  const refs = mentionsIn(text);
  if (refs.length === 0) return facts;
  let board: string | undefined;
  for (const ref of refs) {
    const hidden = writer.kind === "outsider"
      || (writer.kind === "guest" && !guestMaySee(db, writer.deviceId, ref))
      || (writer.kind === "machine" && guestsWhoWrote(db, ref).some((device) => !guestMaySee(db, device, ref)));
    if (hidden) { facts[mentionKey(ref)] = { hidden: true }; continue; }
    if (ref.kind !== "task" || writer.kind === "machine") continue;
    const card = cardElsewhere(db, ref, board ??= chatBoard(db, chat));
    if (card) facts[mentionKey(ref)] = card;
  }
  return facts;
}

/** The text with the note its writer is owed. A database that cannot answer tells the references alone to a person, and nothing to anyone else. */
export function toldWithMentions(db: Database, text: string, writer: MentionWriter, chat: MentionChat): string {
  if (!text.includes("](/")) return text;
  try {
    return withMentionNote(text, mentionFacts(db, text, writer, chat));
  } catch (err) {
    console.warn(`[mention] note not built: ${err instanceof Error ? err.message : String(err)}`);
    return writer.kind === "person" || writer.kind === "machine" ? withMentionNote(text) : text;
  }
}

/** Characters of one cited file a pass with no tools is given. */
export const CITED_FILE_MAX = 10_000;

/** The head of a text file; `null` for what cannot be read as text. */
function headOf(path: string): string | null {
  // Four bytes are the widest character: enough to know the file goes on.
  const buffer = Buffer.alloc((CITED_FILE_MAX + 1) * 4);
  let file: number | null = null;
  try {
    file = openSync(path, "r");
    const read = buffer.subarray(0, readSync(file, buffer, 0, buffer.length, 0));
    return read.includes(0) ? null : read.toString("utf8");
  } catch {
    return null;
  } finally {
    if (file !== null) closeSync(file);
  }
}

/**
 * The content of the files the texts cite, for a pass that has no tools to read
 * them (a regeneration after an edit). `allowed` is the files route's own rule
 * on what may be read. Empty when nothing is cited.
 */
export function citedFilesBlock(texts: readonly string[], allowed: (path: string) => string | null): string {
  const files = mentionsIn(texts.join("\n")).filter((ref) => ref.kind === "file").slice(-MENTION_MAX);
  if (files.length === 0) return "";
  const parts = files.map((ref) => {
    const path = allowed(ref.id);
    const content = path ? headOf(path) : null;
    if (content === null) return `<file path="${ref.id}">\n(Error reading file)\n</file>`;
    const chars = [...content];
    const cut = chars.length > CITED_FILE_MAX ? `${chars.slice(0, CITED_FILE_MAX).join("")}\n...(truncated)` : content;
    return `<file path="${ref.id}">\n${cut}\n</file>`;
  });
  return `[Context files]\n${parts.join("\n\n")}\n[/Context files]\n\n`;
}
