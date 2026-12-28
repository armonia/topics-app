/**
 * `@` mentions: how a thing cited in a message is written, read back, and told
 * to the engine.
 *
 * In the stored message a mention is a markdown link, `[@name](href)`, so it
 * survives every place a message travels through with no column of its own:
 *
 *   /tab/chat/<topicId>   /tab/terminal/<sessionId>   /tab/task/<taskId>   (permalinks of `tab-link.ts`,
 *                                               which `resolve_tab` already reads)
 *   /mention/project/<path>   /mention/file/<path>?in=<project>
 *   /mention/folder/<path>?in=<project>
 *   /mention/agent/<id>       /mention/channel/<chat>
 *
 * Paths stay readable (each segment percent-encoded) so an engine that rebuilds
 * its history from the stored rows still sees them.
 *
 * The note appended for the engine is mirrored in Rust
 * (`native/server-shared/src/shared/mention.rs`); both run the cases of
 * `mention-cases.json`.
 */

export const MENTION_KINDS = ["chat", "terminal", "task", "project", "file", "folder", "agent", "channel"] as const;
export type MentionKind = (typeof MENTION_KINDS)[number];

export interface MentionRef {
  kind: MentionKind;
  /** topicId, taskId, absolute path, agent id or channel chat key. */
  id: string;
  name: string;
  /** The project a file or folder was picked from. */
  projectPath?: string;
}

/** The same thing twice: one kind, one id. */
export const mentionKey = (ref: Pick<MentionRef, "kind" | "id">): string => `${ref.kind}:${ref.id}`;

const LINK = /\[@([^[\]\n]+)\]\((\/(?:tab\/(?:chat|terminal|task)|mention\/(?:project|file|folder|agent|channel))\/[^()\s]+)\)/g;

const encodeSegment = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const encodePath = (path: string): string => path.split("/").map(encodeSegment).join("/");
const decodePath = (path: string): string => path.split("/").map(decodeSegment).join("/");

/** A name that cannot end the link's label early. */
export const mentionName = (name: string): string =>
  name.replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim();

export function mentionHref(ref: MentionRef): string {
  if (ref.kind === "chat" || ref.kind === "terminal" || ref.kind === "task") return `/tab/${ref.kind}/${encodeSegment(ref.id)}`;
  if (ref.kind === "agent" || ref.kind === "channel") return `/mention/${ref.kind}/${encodeSegment(ref.id)}`;
  // A leading slash of an absolute path is the separator already there.
  const path = encodePath(ref.id.replace(/^\//, ""));
  const root = ref.projectPath && ref.kind !== "project" ? `?in=${encodeSegment(ref.projectPath)}` : "";
  return `/mention/${ref.kind}/${path}${root}`;
}

export function parseMentionHref(href: string, name = ""): MentionRef | null {
  const [path = "", query = ""] = href.split("?");
  const match = /^\/(tab|mention)\/([a-z]+)\/(.+)$/.exec(path);
  if (!match) return null;
  const [, door, kind, rest] = match as unknown as [string, string, MentionKind, string];
  const isTabLink = kind === "chat" || kind === "terminal" || kind === "task";
  if (!MENTION_KINDS.includes(kind) || isTabLink !== (door === "tab")) return null;
  if (kind === "project" || kind === "file" || kind === "folder") {
    const root = /(?:^|&)in=([^&]*)/.exec(query)?.[1];
    return { kind, id: `/${decodePath(rest)}`, name, ...(root ? { projectPath: decodeSegment(root) } : {}) };
  }
  return { kind, id: decodeSegment(rest), name };
}

export const mentionLink = (ref: MentionRef): string => `[@${mentionName(ref.name)}](${mentionHref(ref)})`;

/** The mentions written in a text, each once, in order of appearance. */
export function mentionsIn(text: string): MentionRef[] {
  const seen = new Map<string, MentionRef>();
  for (const [, name, href] of text.matchAll(LINK)) {
    const ref = parseMentionHref(href!, name!);
    if (ref && !seen.has(mentionKey(ref))) seen.set(mentionKey(ref), ref);
  }
  return [...seen.values()];
}

/** A text cut at its mentions, for whoever draws them inside plain words. */
export function splitMentions(text: string): (string | MentionRef)[] {
  const out: (string | MentionRef)[] = [];
  let from = 0;
  for (const match of text.matchAll(LINK)) {
    const ref = parseMentionHref(match[2]!, match[1]!);
    if (!ref) continue;
    if (match.index > from) out.push(text.slice(from, match.index));
    out.push(ref);
    from = match.index + match[0].length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

/** The text a person reads where links are not drawn: `@name`. */
export function plainMentions(text: string): string {
  return text.replace(LINK, (whole, name: string, href: string) => (parseMentionHref(href) ? `@${name}` : whole));
}

const escapePattern = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `@name` as a whole token: after a space or an opening, not inside a longer word. */
export const mentionToken = (name: string): RegExp =>
  new RegExp(`(^|[\\s(«"'])@${escapePattern(mentionName(name))}(?![\\p{L}\\p{N}_])`, "gu");

/** What the composer holds (`@name` in the words) into what is sent. */
export function encodeMentions(text: string, refs: readonly MentionRef[]): string {
  // Longest first: a short name must not eat the front of a longer one that starts with it.
  return [...refs]
    .sort((a, b) => b.name.length - a.name.length)
    .reduce((out, ref) => out.replace(mentionToken(ref.name), (_m, before: string) => `${before}${mentionLink(ref)}`), text);
}

/** A sent message back into the composer: the words, and what they cite. */
export function decodeMentions(text: string): { text: string; refs: MentionRef[] } {
  return { text: plainMentions(text), refs: mentionsIn(text) };
}

function noteLine(ref: MentionRef): string {
  const name = JSON.stringify(ref.name);
  switch (ref.kind) {
    case "chat":
      return `- chat ${name} (topic_id: ${ref.id}): read it with read_chat_messages; write to it with send_chat_message, only if asked to.`;
    case "terminal":
      return `- terminal session ${name} (session_id: ${ref.id}): resolve_tab with "/tab/terminal/${ref.id}" says how to read it.`;
    case "task":
      return `- card ${name} (task_id: ${ref.id}): read it with get_task; a card of another project shows in list_tasks with scope "all".`;
    case "project":
      return `- project ${name} (path: ${ref.id})`;
    case "file":
      return `- file ${name} (path: ${ref.id}): read it with your file tools.`;
    case "folder":
      return `- folder ${name} (path: ${ref.id}): look inside it with your file tools.`;
    case "agent":
      return `- agent ${name} (agent_id: ${ref.id})`;
    case "channel":
      return `- channel ${name} (chat: ${ref.id})`;
  }
}

/**
 * What the engine reads under a message that cites something. `null` for a
 * message that cites nothing, and for a command: the CLI takes what follows a
 * command as its arguments.
 */
export function mentionNote(text: string): string | null {
  if (text.trimStart().startsWith("/")) return null;
  const refs = mentionsIn(text);
  if (refs.length === 0) return null;
  return [
    "<mentions>",
    "What the message above cites with @. Citing a thing sends it nothing. Use the tools named below only if you have them.",
    ...refs.map(noteLine),
    "</mentions>",
  ].join("\n");
}

export function withMentionNote(text: string): string {
  const note = mentionNote(text);
  return note ? `${text}\n\n${note}` : text;
}
