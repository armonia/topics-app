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
 * The card is linked to the channel's EXISTING topic (the bridge's topics map,
 * key `discord:<channel>:`, sits next to the bridge database), never to a new
 * one: only that topic carries the Discord chip.
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { channelsDbPath } from "./channels-db-path";

export interface ReviewThreadConfig {
  channels: Record<string, string>;
  command: string[];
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
  return { channels, command };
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
  channelTopicId: string | null;
  previewImage: string | null;
}

/** The topic the bridge keeps for the channel itself, as a row id of the topics table. */
function channelTopicId(db: Database, channel: string): string | null {
  try {
    const map = JSON.parse(readFileSync(join(dirname(channelsDbPath()), "topics.json"), "utf-8")) as Record<string, { sessionKey?: string }>;
    const key = map[`discord:${channel}:`]?.sessionKey;
    if (!key) return null;
    const row = db.query("SELECT id FROM topics WHERE session_key = ?").get(key) as { id: string } | null;
    return row?.id ?? null;
  } catch { return null; }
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
  opts: { config?: ReviewThreadConfig; run?: ThreadRunner } = {},
): Promise<string | null> {
  const config = opts.config ?? readReviewThreadConfig();
  if (config.command.length === 0 || !card.humanAsk || card.channelTopicId || inFlight.has(card.id)) return null;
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
    const topicId = channelTopicId(db, channel);
    if (!topicId) return null;
    const title = card.text.replace(/\s+/g, " ").trim().slice(0, 90);
    const body = card.previewImage ? `${card.humanAsk}\nMEDIA:${card.previewImage}` : card.humanAsk;
    const argv = [...config.command, "send-to", "discord", channel, "--thread", `nuovo:${randomUUID()}:${card.id}|${title}`, body];
    const res = await (opts.run ?? defaultRunner)(argv);
    if (res.code !== 0) return null;
    db.run("UPDATE tasks SET channel_topic_id = ? WHERE id = ? AND channel_topic_id IS NULL", [topicId, card.id]);
    return topicId;
    return null;
  } finally {
    inFlight.delete(card.id);
  }
}
