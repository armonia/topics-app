/**
 * comment-author.ts — who spoke, turned into something a person can read.
 *
 * `task_comments.author` is an IDENTITY, written once and kept forever. What
 * goes on a card is a LABEL, and the two are not the same string. Conflating
 * them is what broke: the agent surface used to sign a comment with the topic
 * NAME, and a dispatched agent's topic name is the task title cut at 60
 * characters (`task-dispatcher.ts`: `name: task.text.slice(0, 60)`). So the
 * card tooltip, which prints `author: content`, opened with half a word:
 *
 *   Girare la barra viva della soglia di compattazione: due brac: ...
 *
 * The writer now stores `agent:<topicId>`, the same shape the status row has
 * always used. This module is the READER, and it exists because 404 distinct
 * authors on the live board are already sentences. They cannot be rewritten:
 * a migration file applies itself to the live database within seconds of being
 * created, and this defect is not worth that risk. So the rows stay, and the
 * label is derived every time they are read.
 *
 * THE RULE, and it is a shape test, not a guess:
 *   1. a reserved role (`user`, `system`, `dispatcher`, `verifier`) is itself;
 *   2. `agent:<id>` becomes `agent <first 8 of id>`, the same short id the
 *      board already prints on a task chip;
 *   3. anything else is free text, and it is shown only when it READS as a
 *      name: one line, at most AUTHOR_NAME_MAX_WORDS words, at most
 *      AUTHOR_NAME_MAX_CHARS characters. Otherwise it is a phrase, and a phrase
 *      is not a speaker, so the label falls back to the generic agent.
 *
 * Rule 3 keeps real names ("Claude Code", "native-browser-pane-web") and drops
 * sentences ("Aggiungi filtri sulla board Kanban"). It cannot separate a
 * one-word title ("Test") from a one-word name, and it does not try to: a short
 * token above a comment is harmless, a mangled sentence is the bug.
 *
 * Pure by construction: one string in, one record out. No clock, no database.
 */

/** The prefix that marks an author as an agent identity rather than a name. */
export const AGENT_AUTHOR_PREFIX = 'agent:';

/**
 * The prefix a collaborator's own write carries (`handleGuestComment` /
 * `handleGuestEdit` in `server/routes/tasks.ts`): `guest:<deviceId>`.
 *
 * Before this kind existed, a `guest:` row fell through every other branch —
 * it does not match a reserved role, it is not `agent:`-prefixed, and its
 * length (a device id) fails `looksLikeName` — and landed on the generic
 * `agent` label. So a collaborator's own comment was shown to the project
 * owner as if a dispatched agent had written it: the one identity the card
 * asks to keep apart from a person's, collapsed into it.
 */
export const GUEST_AUTHOR_PREFIX = 'guest:';

/** The generic agent: no id known, or the stored author was not a name. */
export const AGENT_AUTHOR = 'agent';

/**
 * How much of an agent id reaches the eye. Eight characters is what the board
 * already uses to make a task id recognisable (`shortId` in `board.ts`), so an
 * agent and a card are read at the same glance width.
 */
/**
 * The actor a write is RECORDED under (`done_actor`, `reopened_actor`), given
 * the permission axis and the signature. `actor: "human"` only opens the
 * person's gates; a move signed by an agent (`agent` or `agent:<id>`) is an
 * agent's, so it never reads «closed by you» or «reopened by you».
 */
export function recordedActor<A extends string>(actor: A, by: string | null | undefined): A | 'agent' {
  const signer = (by ?? '').trim();
  return signer === AGENT_AUTHOR || signer.startsWith(AGENT_AUTHOR_PREFIX) ? 'agent' : actor;
}

/**
 * The id an agent signs with when no credential names it: no session token,
 * or one that belongs to no known session. Never a topic id (those are
 * generated, never this word), so it can never equal the assigned session.
 */
export const UNKNOWN_AGENT_ID = 'unknown';

/**
 * The id an agent signs with when it presents a credential that names no
 * session: `x-agent-token`, the shared daemon token, a bearer. Every agent
 * holds those, the assigned session included, so this signature may be the
 * assigned session itself and `pendingReopen` never delivers it (a missed
 * note beats a reject loop). A caller with no credential at all (a
 * coordinator's curl, a script) signs `agent:unknown` and is delivered.
 */
export const UNIDENTIFIED_AGENT_ID = 'unidentified';

/**
 * THE ONE SHAPE of an agent signature: `agent:<id>`, lowercase prefix, the id
 * with every whitespace removed and its case kept (topic ids are opaque).
 * Every writer goes through it and `pendingReopen` compares only this shape,
 * so `agent: tp1` and `agent:tp1` can never be two different speakers again.
 */
export function agentAuthor(id: string | null | undefined): string {
  const clean = (id ?? '').replace(/\s+/g, '');
  return `${AGENT_AUTHOR_PREFIX}${clean || UNKNOWN_AGENT_ID}`;
}

/**
 * The canonical form of a stored or incoming author when it is an agent
 * signature (`agent:<id>` in any spacing or prefix case), else null. A bare
 * `agent` is NOT a signature: it names nobody, so it returns null and the
 * caller decides (see `pendingReopen`).
 */
export function canonicalAgentAuthor(author: string | null | undefined): string | null {
  const m = /^\s*agent\s*:(.*)$/is.exec(author ?? '');
  return m ? agentAuthor(m[1]) : null;
}

export const AGENT_ID_SHORT_CHARS = 8;

/**
 * A name fits in a label slot. Above this it is prose, whatever it says. The
 * number is the width of the widest thing we are willing to print where a
 * speaker's name belongs, and it is well under the 59-60 characters that every
 * stored task title lands on.
 */
export const AUTHOR_NAME_MAX_CHARS = 24;

/**
 * A name is a token or a short run of tokens. Past three words it is a sentence
 * fragment, and the live board proves it: every stored author with four or more
 * words is a task title.
 */
export const AUTHOR_NAME_MAX_WORDS = 3;

/** The roles the board writes itself. Each one means something to the reader. */
export const RESERVED_AUTHORS = ['user', 'system', 'dispatcher', 'verifier'] as const;

export type ReservedAuthor = (typeof RESERVED_AUTHORS)[number];

/** A reserved role, an agent, or a collaborator writing through a shared grant. */
export type CommentAuthorKind = ReservedAuthor | 'agent' | 'guest';

export interface CommentAuthorLabel {
  /** Which surface spoke. Drives styling, never the printed text. */
  kind: CommentAuthorKind;
  /** What to print. Never empty, never a sentence, never cut mid-word. */
  label: string;
  /** The agent identity when the author carried one, else null. */
  agentId: string | null;
  /** The device id when the author was `guest:<deviceId>`, else null. The
   *  caller resolves this to a person/device NAME (a DB lookup this pure
   *  module cannot do) and overrides `label` for display. */
  guestDeviceId: string | null;
  /** True when `label` is not the stored author verbatim. */
  derived: boolean;
}

/**
 * Did the agent write this comment? The one predicate the readers share, so
 * a collaborator's note or a board-signed row is never taken for the agent's
 * word. Legacy free-text authors stay agents, as in `commentAuthorLabel`.
 */
export function isAgentAuthor(author: string | null | undefined): boolean {
  return commentAuthorLabel(author).kind === 'agent';
}

/**
 * The same predicate for SQL, over `column` (a trusted identifier, never user
 * input). Mirrors `isAgentAuthor`: trimmed of space, tab and line breaks (SQLite
 * TRIM alone strips only spaces, so '	user' would diverge from JS),
 * case-insensitive, NULL is an agent.
 */
export function agentAuthorSql(column = 'author'): string {
  const roles = RESERVED_AUTHORS.map((role) => `'${role}'`).join(', ');
  const normalized = `LOWER(TRIM(COALESCE(${column}, ''), ' ' || char(9) || char(10) || char(13)))`;
  return `(${normalized} NOT IN (${roles}) AND ${normalized} NOT LIKE '${GUEST_AUTHOR_PREFIX}%')`;
}

/** Is this string one of the roles the board writes for itself? */
function reservedAuthor(trimmed: string): ReservedAuthor | null {
  const lower = trimmed.toLowerCase();
  return (RESERVED_AUTHORS as readonly string[]).includes(lower) ? (lower as ReservedAuthor) : null;
}

/**
 * Does this free text read as a name? One line, few words, short. The three
 * conditions are independent and any one of them is enough to reject: a single
 * 40-character token is as unreadable as four short words.
 */
function looksLikeName(trimmed: string): boolean {
  if (!trimmed || trimmed.length > AUTHOR_NAME_MAX_CHARS) return false;
  if (/[\n\r]/.test(trimmed)) return false;
  return trimmed.split(/\s+/).length <= AUTHOR_NAME_MAX_WORDS;
}

/**
 * The display record for a stored `task_comments.author`.
 *
 * Accepts anything, including null and undefined: this runs on rows written by
 * older code, and a card must not blank out because a column did.
 */
export function commentAuthorLabel(author: string | null | undefined): CommentAuthorLabel {
  const trimmed = typeof author === 'string' ? author.trim() : '';

  const role = reservedAuthor(trimmed);
  if (role) return { kind: role, label: role, agentId: null, guestDeviceId: null, derived: role !== author };

  if (trimmed.toLowerCase().startsWith(GUEST_AUTHOR_PREFIX)) {
    const id = trimmed.slice(GUEST_AUTHOR_PREFIX.length).trim();
    // Placeholder label: the caller (which has the database) overrides it with
    // the resolved person/device name. Without a resolution this still reads
    // as "someone else", never as "you" or "an agent" — the wrong label this
    // kind exists to stop.
    return { kind: 'guest', label: 'guest', agentId: null, guestDeviceId: id || null, derived: true };
  }

  if (trimmed.toLowerCase().startsWith(AGENT_AUTHOR_PREFIX)) {
    const id = trimmed.slice(AGENT_AUTHOR_PREFIX.length).trim();
    if (!id) return { kind: 'agent', label: AGENT_AUTHOR, agentId: null, guestDeviceId: null, derived: true };
    return {
      kind: 'agent',
      label: `${AGENT_AUTHOR} ${id.slice(0, AGENT_ID_SHORT_CHARS)}`,
      agentId: id,
      guestDeviceId: null,
      derived: true,
    };
  }

  if (looksLikeName(trimmed)) {
    return { kind: 'agent', label: trimmed, agentId: null, guestDeviceId: null, derived: trimmed !== author };
  }
  return { kind: 'agent', label: AGENT_AUTHOR, agentId: null, guestDeviceId: null, derived: true };
}
