import type { AppContext } from "../types";

const FULL_ID_KEY = /^topic:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * A key carrying the topic's full uuid ("topic:<uuid>") is not the stored key ("topic:<8 chars>"):
 * resolve it by id so the message lands on the real chat. Returns null for an id that names no chat;
 * any other key passes through unchanged.
 */
export function resolveFullIdSessionKey<K>(ctx: Pick<AppContext, "getTopicBySessionKey" | "getTopicById">, key: K): K | string | null {
  const m = typeof key === "string" ? FULL_ID_KEY.exec(key) : null;
  if (!m) return key;
  return (ctx.getTopicBySessionKey(key as string) ?? ctx.getTopicById(m[1]))?.sessionKey ?? null;
}
