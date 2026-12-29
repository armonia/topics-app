/**
 * WHAT THE OWNER ASKED FOR IS NOT DROPPED IN SILENCE (KANBAN-OWNER-ARCHIVE-01).
 *
 * A person asks for something in a chat, the chat opens card A quoting them,
 * and A's agent opens card B for the part it did not do. Later an agent
 * archives B with a note about something else: no delivery, and nobody ever
 * weighed the archive against the words that started it. So an agent that takes
 * such a card down must quote those words in its note.
 *
 * Whose words count is read off the card's lineage: the card, its parent, and
 * the card whose chat opened it, all the way up.
 */
import type { Database } from "bun:sqlite";
import { CONTEXT_PREFIX, MACHINE_ROW_SQL } from "../../shared/prompt-number";
import { CREATED_BY_HUMAN } from "../../shared/created-by";
import { isPersonByInterface } from "../lib/person-signature";
import type { StopCause } from "../lib/abort-cause";
import { TaskServiceError } from "./tasks/shared-constants";
import type { TaskService } from "./tasks";

const MIN_QUOTED_WORDS = 4;
const EXAMPLE_WORDS = 12;

interface LineageRow {
  id: string;
  text: string | null;
  description: string | null;
  created_at: string;
  created_by: string | null;
  created_by_topic_id: string | null;
  origin_topic_id: string | null;
  parent_task_id: string | null;
}

/** Lower case, punctuation as a space, single spaces: two spellings of the same words compare equal. */
const normalize = (s: string): string => s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const wordCount = (normalized: string): number => (normalized ? normalized.split(" ").length : 0);

/**
 * The cards that worked in this chat. `assigned_topic_id` is cleared at every
 * requeue, so `topic_id` (written once, never cleared) and the attempts keep
 * the link: without them a card would lose its origin as soon as it is parked.
 */
function cardsWorkedIn(db: Database, topicId: string): string[] {
  return (db.query(
    `SELECT id FROM tasks WHERE assigned_topic_id = ?1 OR topic_id = ?1
     UNION SELECT task_id AS id FROM task_attempts WHERE topic_id = ?1`,
  ).all(topicId) as Array<{ id: string }>).map((r) => r.id);
}

/** The owners' names as a card may write them: the whole name and the first name. */
function ownerNames(db: Database): string[] {
  const rows = db.query(
    "SELECT p.display_name AS name FROM installation_owners o JOIN people p ON p.id = o.person_id",
  ).all() as Array<{ name: string }>;
  return [...new Set(rows.flatMap(({ name }) => [name.trim(), name.trim().split(/\s+/)[0] ?? ""]))].filter(Boolean);
}

/** Does a description name an owner, whole name or first name, on word boundaries? In doubt the card is protected. */
function namesOwner(db: Database, description: string): boolean {
  return ownerNames(db).some((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(description);
  });
}

/** The «...» passages a description introduces with an owner's name, such as `Ann, 17/12: «...»`. */
function quotesOfOwner(db: Database, description: string): string[] {
  if (!description.includes("«")) return [];
  const names = ownerNames(db).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!names.length) return [];
  const introduced = new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.join("|")})(?![\\p{L}\\p{N}])[^«»\\n]{0,80}«([^»]+)»`, "giu");
  return [...description.matchAll(introduced)].map((m) => m[1]!);
}

/** A channel turn wraps each message with its sender: only the owner's own are their words. */
function ownerSpeechIn(content: string): string[] {
  if (!content.includes("<messaggio da=")) return [content]; // allow-italian: the tag the channel gateway writes
  return [...content.matchAll(/<messaggio da="[^"]*"([^>]*)>([\s\S]*?)(?=<\/messaggio>|<messaggio da=|$)/g)] // allow-italian: same tag
    .filter((m) => /proprietario="s[iì]"/.test(m[1]!)) // allow-italian: the owner mark of that tag
    .map((m) => m[2]!);
}

/** What the owner typed in a chat before `before`, newest first. */
function ownerMessages(db: Database, topicId: string, before: string): string[] {
  const rows = db.query(
    `SELECT content FROM messages
      WHERE session_key = (SELECT session_key FROM topics WHERE id = ?1)
        AND role = 'user' AND timestamp <= ?2
        AND author_person_id IN (SELECT person_id FROM installation_owners)
        AND (NOT ${MACHINE_ROW_SQL} OR content LIKE '%<messaggio da=%')
        AND NOT (typeof(blocks) = 'text' AND (blocks LIKE '%"kind":"agent-message"%' OR blocks LIKE '%"byAgent":true%'))
      ORDER BY timestamp DESC`,
  ).all(topicId, before) as Array<{ content: string | null }>;
  return rows.map((r) => r.content ?? "").filter((c) => c && !c.startsWith(CONTEXT_PREFIX)).flatMap(ownerSpeechIn);
}

/** Every sentence of the owner this card descends from, the closest first. Empty = nobody asked for it. */
export function ownerWordsOf(db: Database, taskId: string): string[] {
  const words: string[] = [];
  const seen = new Set<string>();
  const queue = [taskId];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const card = db.query(
      `SELECT id, text, description, created_at, created_by, created_by_topic_id, origin_topic_id, parent_task_id
         FROM tasks WHERE id = ?`,
    ).get(id) as LineageRow | null;
    if (!card) continue;
    if (card.created_by === CREATED_BY_HUMAN) words.push(card.text ?? "", card.description ?? "");
    words.push(...quotesOfOwner(db, card.description ?? ""));
    // A description that names the owner of the board is their request: whoever archives it asks.
    if (namesOwner(db, card.description ?? "")) words.push(card.description ?? "");
    for (const chat of new Set([card.created_by_topic_id, card.origin_topic_id])) {
      if (chat && !cardsWorkedIn(db, chat).length) words.push(...ownerMessages(db, chat, card.created_at));
    }
    if (card.parent_task_id) queue.push(card.parent_task_id);
    if (card.created_by_topic_id) queue.push(...cardsWorkedIn(db, card.created_by_topic_id));
  }
  return words.filter((w) => normalize(w));
}

/** Does the note carry, between quotes, at least four words in a row of one of these sentences? */
function quotesOneOf(note: string, words: readonly string[]): boolean {
  const said = words.map((w) => ` ${normalize(w)} `);
  return [...note.matchAll(/«([^»]+)»|“([^”]+)”|"([^"]+)"/g)]
    .map((m) => m[1] ?? m[2] ?? m[3]!)
    .flatMap((quote) => [quote, ...quote.split(/\.{3}|…/)])
    .map(normalize)
    .some((quote) => wordCount(quote) >= MIN_QUOTED_WORDS && said.some((s) => s.includes(` ${quote} `)));
}

/** The opening words of a sentence long enough to be quoted, or null when there is none. */
function exampleFrom(words: readonly string[]): string | null {
  const long = words.find((w) => wordCount(normalize(w)) >= MIN_QUOTED_WORDS);
  return long ? long.replace(/[«»“”"]/g, " ").trim().split(/\s+/).slice(0, EXAMPLE_WORDS).join(" ") : null;
}

/**
 * The unfinished cards an archive of `rootId` really takes down. Without
 * `withChildren` the board unhooks the open direct children first, so they and
 * what hangs under them stay: same pruning as `assertNoLiveDependents`.
 */
function unfinishedCardsGoingDown(db: Database, rootId: string, withChildren: boolean): string[] {
  return (db.query(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM tasks WHERE id = ?1
       UNION
       SELECT t.id FROM tasks t JOIN subtree s ON t.parent_task_id = s.id
        WHERE ?2 = 1 OR t.parent_task_id <> ?1 OR t.status = 'done'
     )
     SELECT t.id FROM subtree s JOIN tasks t ON t.id = s.id WHERE t.archived = 0 AND t.status <> 'done'`,
  ).all(rootId, withChildren ? 1 : 0) as Array<{ id: string }>).map((r) => r.id);
}

/** The `note` of an archive: in the JSON body, or `?note=` for a caller whose DELETE carries no body. */
export async function archiveNoteOf(req: Request): Promise<string> {
  let body: { note?: unknown } | null = null;
  try { body = JSON.parse(await req.text()); } catch { /* a DELETE with no body is the ordinary one */ }
  const note = typeof body?.note === "string" && body.note.trim() ? body.note : new URL(req.url).searchParams.get("note");
  return note?.trim() ?? "";
}

/** The two halves of an archive: `check` before any effect, `record` once the cards are down. */
export interface ArchiveGate {
  check(taskId: string, opts?: { withChildren?: boolean }): void;
  record(taskId: string): void;
}

/** The gate itself, without the exemption: every card going down must quote its owner's words in `note`. */
export function assertArchiveQuote(
  db: Database, taskId: string, { withChildren, note }: { withChildren: boolean; note: string },
): void {
  const text = note.trim();
  for (const id of unfinishedCardsGoingDown(db, taskId, withChildren)) {
    const words = ownerWordsOf(db, id);
    if (!words.length || quotesOneOf(text, words)) continue;
    const example = exampleFrom(words);
    throw new TaskServiceError("archive_needs_owner_quote", example
      ? `card ${id} comes from a request of the owner and has no delivery: archiving it needs a note that quotes their words. Send the request again with the note, as JSON body {"note": "..."} or as ?note=, saying why the card goes and quoting between «...» at least ${MIN_QUOTED_WORDS} words in a row of what they asked, for example: «${example}».`
      : `card ${id} comes from a request of the owner, has no delivery, and their words are too few to quote (at least ${MIN_QUOTED_WORDS} in a row): deliver it, or leave it to the owner to archive from the app.`);
  }
}

/** One request that archives: who sends it, why the turn stops, and the note it carries. */
export function archiveGate(
  req: Request, db: Database, svc: Pick<TaskService, "addComment">,
  { note, signer, cause = "user" }: { note: unknown; signer: string; cause?: StopCause },
): ArchiveGate {
  const text = typeof note === "string" ? note.trim() : "";
  // A machine cause is another node's revocation: a fact, not somebody's choice.
  const exempt = cause !== "user" || isPersonByInterface(req, db);
  return {
    check(taskId, opts) {
      if (exempt) return;
      assertArchiveQuote(db, taskId, { withChildren: opts?.withChildren === true, note: text });
    },
    record(taskId) {
      if (text) svc.addComment({ taskId, author: signer, content: text });
    },
  };
}
