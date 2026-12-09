/**
 * A card that reaches review with a question for the person and no channel
 * gets a Discord thread in its project's channel, so the question is not left
 * on the board alone (card 1cabbf2f).
 *
 * Everything that varies per installation is configuration, empty by default
 * (feature off):
 *  - `TOPICS_REVIEW_THREAD_CHANNELS`: JSON map `{ "<project id | name | slug>": "<channel id>" }`.
 *  - `TOPICS_REVIEW_THREAD_COMMAND`: the bridge command, split on spaces; it is
 *    called as `<command> send-to discord <channel id> --thread "nuovo:<uuid>:<card id>|<title>" "<message>"` // allow-italian: bridge protocol word
 *    (the `nuovo:` placeholder is what the bridge reads as "open a new thread"; // allow-italian: bridge protocol word
 *    the full card id lets the bridge comment on the card). An image goes as a
 *    `MEDIA:<absolute path>` line inside the message.
 *
 * Only a question of a PERSON class (visual, money, public, people, irreversible,
 * decision) reaches Discord: technical and system doubts are settled by the
 * master, never by the owner. The message mentions the owner
 * (`TOPICS_REVIEW_THREAD_OWNER`, a Discord user id; empty = no mention) and
 * carries a plain-words question, the recommended answer and the card link
 * (`TOPICS_REVIEW_THREAD_CARD_URL`, with `{id}`; empty = no link), not the
 * agent's raw text. A card that already has a thread in the bridge (its
 * `threads` table) gets the message there instead of a new thread.
 *
 * The card is linked to the topic of the THREAD (the bridge's topics map, key
 * `discord:<channel>:<thread>`, sits next to the bridge database), never to a
 * new one and never to the channel's: only the thread's topic carries the
 * Discord chip and receives the follow-ups.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PERSON_ASK_CLASSES } from "../../shared/ask-class";
import { readCardThreads } from "../routes/agent-channels";
import { channelsDbPath } from "./channels-db-path";

export interface ReviewThreadConfig {
  channels: Record<string, string>;
  command: string[];
  ownerId: string;
  cardUrl: string;
}

export type ThreadRunner = (argv: string[]) => Promise<{ code: number }>;

export function readReviewThreadConfig(env: NodeJS.ProcessEnv = process.env): ReviewThreadConfig {
  let channels: Record<string, string> = {};
  try {
    const parsed = JSON.parse(env.TOPICS_REVIEW_THREAD_CHANNELS || "{}");
    if (parsed && typeof parsed === "object") {
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "string" && v.trim()) channels[k.toLowerCase()] = v.trim();
    }
  } catch { channels = {}; }
  const command = (env.TOPICS_REVIEW_THREAD_COMMAND || "").trim().split(/\s+/).filter(Boolean);
  return { channels, command, ownerId: (env.TOPICS_REVIEW_THREAD_OWNER || "").trim(), cardUrl: (env.TOPICS_REVIEW_THREAD_CARD_URL || "").trim() };
}

/** A hung bridge must not keep the card in flight forever. */
const BRIDGE_TIMEOUT_MS = 60_000;

const defaultRunner: ThreadRunner = async (argv) => {
  const proc = Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", timeout: BRIDGE_TIMEOUT_MS });
  return { code: await proc.exited };
};

export interface ReviewThreadCard {
  id: string;
  text: string;
  projectId: string | null;
  humanAsk: string | null;
  humanAskClass?: string | null;
  channelTopicId: string | null;
  previewImage: string | null;
}

/** A line that reads as agent shell output: a log, a commit, a command. */
const AGENT_NOISE = /\b[0-9a-f]{7,40}\b|^\s*[$>#]|\bgit\b|exit code|\bHEAD\b|^\s*at\s|\.(ts|tsx|js|json|md)\b/i;

/** The question in plain words: the clean lines of the agent's text, capped. */
function plainQuestion(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const clean = lines.filter((l) => !AGENT_NOISE.test(l) && !/^(consigliata|recommended)\b/i.test(l)); // allow-italian: matches the agent's word
  const text = clean.join(" ").replace(/\s+/g, " ");
  return text.length > 280 ? `${text.slice(0, 277)}...` : text;
}

/** The recommended answer the agent wrote ("Consigliata: ..."), if any. */ // allow-italian: matches the agent's word
function recommendedAnswer(raw: string): string | null {
  const m = /(?:consigliata|recommended)\s*:?\s*([^\n]+)/i.exec(raw); // allow-italian: matches the agent's word
  return m && !AGENT_NOISE.test(m[1]) ? m[1].trim().slice(0, 200) : null;
}

function buildThreadMessage(card: ReviewThreadCard, config: ReviewThreadConfig): string {
  const title = card.text.replace(/\s+/g, " ").trim().slice(0, 90);
  const mention = config.ownerId ? `<@${config.ownerId}> ` : "";
  const question = plainQuestion(card.humanAsk ?? "");
  const recommended = recommendedAnswer(card.humanAsk ?? "");
  const link = config.cardUrl ? config.cardUrl.replace("{id}", card.id) : "";
  return [
    `${mention}serve la tua risposta su «${title}»`, // allow-italian: message read by the person
    question ? `Domanda: ${question}` : "", // allow-italian: message read by the person
    recommended ? `Consigliata: ${recommended}` : "", // allow-italian: message read by the person
    link ? `Scheda: ${link}` : "", // allow-italian: message read by the person
    card.previewImage ? `MEDIA:${card.previewImage}` : "",
  ].filter(Boolean).join("\n");
}

/** The topic the bridge keeps for a channel (or one of its threads), as a row id of the topics table. */
function channelTopicId(db: Database, channel: string, thread = ""): string | null {
  try {
    const map = JSON.parse(readFileSync(join(dirname(channelsDbPath()), "topics.json"), "utf-8")) as Record<string, { sessionKey?: string }>;
    const key = map[`discord:${channel}:${thread}`]?.sessionKey;
    if (!key) return null;
    const row = db.query("SELECT id FROM topics WHERE session_key = ?").get(key) as { id: string } | null;
    return row?.id ?? null;
  } catch { return null; }
}

/** How far back a sibling card's thread still counts as the live thread of the same work. */
const SIBLING_WINDOW_MS = 72 * 3_600_000;

/**
 * The live thread of the same work: a card of the same project, already linked to a
 * thread and touched in the last 72 h. The question goes there instead of a new thread.
 */
function siblingThread(db: Database, card: ReviewThreadCard, threadsOf: (cardId: string) => { chat: string; thread: string }[]): { chat: string; thread: string } | undefined {
  if (!card.projectId) return undefined;
  try {
    const since = new Date(Date.now() - SIBLING_WINDOW_MS).toISOString();
    const rows = db.query(
      "SELECT id FROM tasks WHERE project_id = ? AND id <> ? AND channel_topic_id IS NOT NULL AND updated_at >= ? ORDER BY updated_at DESC LIMIT 20",
    ).all(card.projectId, card.id, since) as { id: string }[];
    for (const r of rows) {
      const found = threadsOf(r.id).at(-1);
      if (found) return found;
    }
  } catch { /* a database without these columns: no sibling */ }
  return undefined;
}

/** Cards a thread is being opened for right now: a second review pass in the same tick must not open another. */
const inFlight = new Set<string>();

/**
 * Opens the thread and links the card. Returns the linked topic id, or null when
 * nothing was done (off, already linked, no channel for the project, bridge failed).
 */
export async function openReviewThread(
  db: Database,
  card: ReviewThreadCard,
  opts: { config?: ReviewThreadConfig; run?: ThreadRunner; threadsOf?: (cardId: string) => { chat: string; thread: string }[] } = {},
): Promise<string | null> {
  const config = opts.config ?? readReviewThreadConfig();
  const personClass = (PERSON_ASK_CLASSES as readonly string[]).includes(card.humanAskClass ?? "");
  if (config.command.length === 0 || !card.humanAsk || !personClass || card.channelTopicId || inFlight.has(card.id)) return null;
  const project: { name?: string; slug?: string } = {};
  try {
    const row = card.projectId ? (db.query("SELECT name, slug FROM projects WHERE id = ?").get(card.projectId) as typeof project | null) : null;
    if (row) Object.assign(project, row);
  } catch { /* a database without the projects table: the id alone is the key */ }
  const keys = [card.projectId, project.name, project.slug].filter((k): k is string => !!k).map((k) => k.toLowerCase());
  const channel = keys.map((k) => config.channels[k]).find(Boolean);
  if (!channel) return null;
  inFlight.add(card.id);
  try {
    // Re-read: another pass may have linked the card since the caller read it.
    const fresh = db.query("SELECT channel_topic_id FROM tasks WHERE id = ?").get(card.id) as { channel_topic_id: string | null } | null;
    if (!fresh || fresh.channel_topic_id) return null;
    const title = card.text.replace(/\s+/g, " ").trim().slice(0, 90);
    const body = buildThreadMessage(card, config);
    const run = opts.run ?? defaultRunner;
    const threadsOf = opts.threadsOf ?? ((id) => readCardThreads(channelsDbPath(), id));
    const existing = threadsOf(card.id).at(-1) ?? siblingThread(db, card, threadsOf);
    const existingTopic = existing ? channelTopicId(db, existing.chat || channel, existing.thread) : null;
    const argv = existing
      ? [...config.command, "send-to", "discord", existing.thread, body]
      : [...config.command, "send-to", "discord", channel, "--thread", `nuovo:${randomUUID()}:${card.id}|${title}`, body];
    const res = await run(argv);
    if (res.code !== 0) return null;
    // The card follows the THREAD's topic, never the channel's: a thread the bridge just opened is read back from its table.
    let topicId = existingTopic;
    if (!topicId) {
      const opened = threadsOf(card.id).at(-1);
      topicId = opened ? channelTopicId(db, opened.chat || channel, opened.thread) : null;
    }
    if (!topicId) return null;
    db.run("UPDATE tasks SET channel_topic_id = ? WHERE id = ? AND channel_topic_id IS NULL", [topicId, card.id]);
    return topicId;
  } finally {
    inFlight.delete(card.id);
  }
}
