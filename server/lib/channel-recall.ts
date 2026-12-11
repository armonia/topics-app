/**
 * A QUESTION BORN IN A CHANNEL COMES BACK TO THAT CHANNEL WHEN THE ANSWER EXISTS.
 *
 * The route registers the place a message came from (`register`). When the
 * turn of that chat ends, the last finished assistant message written after
 * the question is posted there through the bridge command. A post the bridge
 * refuses (or no answer yet) leaves the place owed to the next turn end, and
 * the table survives a restart. A place is answered once: the row goes in the
 * same step as a successful post.
 *
 * Configuration, empty by default (feature off): `TOPICS_RECALL_COMMAND`, the
 * bridge command split on spaces, called as
 * `<command> send-to <platform> <channel> [--thread <thread>] <text>`.
 */
import type { Database } from "bun:sqlite";
import { onTurnEnded } from "./turn-ended";

export interface RecallTarget {
  platform: string;
  channel: string;
  thread?: string | null;
}

export type RecallRunner = (argv: string[]) => Promise<{ code: number }>;

export interface ChannelRecall {
  /** The chat's turn owes this place an answer. Returns false when the feature is off. */
  register(sessionKey: string, target: RecallTarget): boolean;
  /** Posts what is owed on this session now; resolves with how many places were answered. */
  deliver(sessionKey: string): Promise<number>;
  /** Subscribes to turn ends; returns the unsubscribe. */
  start(): () => void;
}

const BRIDGE_TIMEOUT_MS = 60_000;

const defaultRunner: RecallRunner = async (argv) => {
  const proc = Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", timeout: BRIDGE_TIMEOUT_MS });
  return { code: await proc.exited };
};

export function readRecallCommand(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.TOPICS_RECALL_COMMAND || "").trim().split(/\s+/).filter(Boolean);
}

interface OwedRow { platform: string; channel: string; thread: string; created_at: string }

export function createChannelRecall(deps: {
  db: Database;
  command?: string[];
  run?: RecallRunner;
  log?: (message: string) => void;
}): ChannelRecall {
  const { db } = deps;
  const command = deps.command ?? readRecallCommand();
  const run = deps.run ?? defaultRunner;
  const log = deps.log ?? ((m) => console.warn(`[channel-recall] ${m}`));
  /** A place being posted right now: two turn ends in a row must not post twice. */
  const inFlight = new Set<string>();

  function lastAnswerAfter(sessionKey: string, since: string): string | null {
    const row = db.query(
      `SELECT content FROM messages
        WHERE session_key = ? AND role = 'assistant' AND partial = 0 AND timestamp >= ? AND TRIM(content) <> ''
        ORDER BY sort_order DESC, rowid DESC LIMIT 1`,
    ).get(sessionKey, since) as { content: string } | null;
    return row?.content ?? null;
  }

  async function deliver(sessionKey: string): Promise<number> {
    if (command.length === 0) return 0;
    const owed = db.query(
      `SELECT platform, channel, thread, created_at FROM channel_recalls WHERE session_key = ? ORDER BY created_at`,
    ).all(sessionKey) as OwedRow[];
    let answered = 0;
    for (const place of owed) {
      const id = `${sessionKey}|${place.platform}|${place.channel}|${place.thread}`;
      if (inFlight.has(id)) continue;
      const text = lastAnswerAfter(sessionKey, place.created_at);
      if (text === null) continue;
      inFlight.add(id);
      try {
        const argv = [...command, "send-to", place.platform, place.channel, ...(place.thread ? ["--thread", place.thread] : []), text];
        const res = await run(argv);
        if (res.code !== 0) { log(`the bridge refused the answer for ${place.platform}:${place.channel} (exit ${res.code}), still owed`); continue; }
        db.run(
          `DELETE FROM channel_recalls WHERE session_key = ? AND platform = ? AND channel = ? AND thread = ?`,
          [sessionKey, place.platform, place.channel, place.thread],
        );
        answered++;
      } catch (err) {
        log(`posting to ${place.platform}:${place.channel} failed, still owed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlight.delete(id);
      }
    }
    return answered;
  }

  return {
    register(sessionKey, target) {
      if (command.length === 0 || !target.platform || !target.channel) return false;
      // Asked again from the same place: the newer question is the one to answer.
      db.run(
        `INSERT INTO channel_recalls (session_key, platform, channel, thread, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_key, platform, channel, thread) DO UPDATE SET created_at = excluded.created_at`,
        [sessionKey, target.platform, target.channel, target.thread ?? "", new Date().toISOString()],
      );
      return true;
    },
    deliver,
    start() {
      return onTurnEnded((sessionKey) => { void deliver(sessionKey); });
    },
  };
}
