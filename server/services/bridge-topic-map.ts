/**
 * The channel bridge's stable topic map (read-only, another repo's data):
 * `topics.json` next to its database, keys `discord:<channel>:<thread>` (or
 * `discord:<channel>:` for a channel, `discord:<scope>:<channel>:<thread>` for
 * a scoped bridge) mapping to the Topics topic id and session key. Inverted
 * here to topic id -> the channel and thread ids, with no title involved.
 */
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { channelsDbPath } from "./channels-db-path";

const CACHE_MS = 60_000;
let cache: { at: number; path: string; byTopic: Map<string, string[]> } | null = null;

export function bridgeTopicMapPath(env: Record<string, string | undefined> = process.env): string {
  return env.JARVIS_CHANNELS_TOPICS?.trim() || join(dirname(channelsDbPath(env)), "topics.json");
}

const isSnowflake = (s: string) => /^\d{5,}$/.test(s);

/** Parses the file's text into topic id (and session key) -> channel and thread ids. */
export function parseBridgeTopicMap(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let data: unknown;
  try { data = JSON.parse(text); } catch { return out; }
  if (!data || typeof data !== "object") return out;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    const ids = key.split(":").filter(isSnowflake);
    if (!ids.length || !value) continue;
    const v = typeof value === "string" ? { id: value } : (value as Record<string, unknown>);
    for (const ref of [v.id, v.topic_id, v.topicId, v.session_key, v.sessionKey]) {
      if (typeof ref !== "string" || !ref) continue;
      const list = out.get(ref) ?? [];
      for (const id of ids) if (!list.includes(id)) list.push(id);
      out.set(ref, list);
    }
  }
  return out;
}

/** The channel and thread ids of a topic (by id or session key); empty when the bridge does not map it. */
export function bridgeIdsOfTopic(ref: string, path: string = bridgeTopicMapPath()): string[] {
  if (!ref) return [];
  if (!cache || cache.path !== path || Date.now() - cache.at > CACHE_MS) {
    let byTopic = new Map<string, string[]>();
    try { if (existsSync(path)) byTopic = parseBridgeTopicMap(readFileSync(path, "utf8")); } catch { /* unreadable: no ids */ }
    cache = { at: Date.now(), path, byTopic };
  }
  return cache.byTopic.get(ref) ?? [];
}

/** @internal Test seam: forgets the cached map. */
export function resetBridgeTopicMapCacheForTests(): void { cache = null; }

/**
 * The session key of the topic a Discord thread (or channel) id belongs to, through the same stable map; null when
 * the bridge does not map it. This is how a rule names a destination by thread instead of by chat.
 */
export function sessionKeyOfBridgeThread(threadId: string, path: string = bridgeTopicMapPath()): string | null {
  if (!isSnowflake(threadId)) return null;
  let data: unknown;
  try { data = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; }
  if (!data || typeof data !== "object") return null;
  // The same id can appear under several bridges (`discord:`, `jarvis:discord:`, a scoped one) with different
  // session keys. The plain `discord:` entries win; two distinct keys at the same level are an ambiguity: refused.
  const plain = new Set<string>();
  const scoped = new Set<string>();
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    // Exact match on the last id of the key (the thread, or the channel of a `discord:<channel>:` entry): a channel id must not hit the first thread under it.
    if (key.split(":").filter(Boolean).pop() !== threadId || !value) continue;
    const v = typeof value === "string" ? { id: value } : (value as Record<string, unknown>);
    const ref = [v.session_key, v.sessionKey, v.id].find((r): r is string => typeof r === "string" && !!r);
    if (ref) (key.startsWith("discord:") ? plain : scoped).add(ref);
  }
  const pool = plain.size ? plain : scoped;
  if (pool.size === 1) return [...pool][0];
  return null;
}
