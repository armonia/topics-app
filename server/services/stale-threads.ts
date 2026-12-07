/**
 * Discord threads the bot opened and then left idle (card 80296b19).
 *
 * A thread is stale when the bot owns it, it is still open (not archived or
 * locked), its last message is older than the limit, and its name does not
 * carry a status dot (a running job or a scheduled wake-up waits on purpose).
 * Read-only: nothing here ever writes to Discord. Token and guild come from the
 * caller, never from a built-in default.
 */
const DISCORD_EPOCH_MS = 1420070400000;
/** Clock and hourglass: the dots the channels service puts on a waiting thread. */
const ACTIVE_DOTS = ["\u{1F552}", "\u23F3"];

export interface DiscordThread {
  id: string;
  name?: string | null;
  owner_id?: string | null;
  parent_id?: string | null;
  last_message_id?: string | null;
  thread_metadata?: { archived?: boolean; locked?: boolean } | null;
}

export interface StaleThread {
  id: string;
  name: string | null;
  parent: string | null;
  idleHours: number;
}

function snowflakeMs(id: string): number {
  return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

export function findStaleThreads(threads: DiscordThread[], botId: string, nowMs: number, maxAgeHours = 24): StaleThread[] {
  const out: StaleThread[] = [];
  for (const t of threads) {
    if (String(t.owner_id) !== String(botId)) continue;
    const name = t.name ?? "";
    if (ACTIVE_DOTS.some((d) => name.trimStart().startsWith(d))) continue;
    if (t.thread_metadata?.archived || t.thread_metadata?.locked) continue;
    const idleHours = (nowMs - snowflakeMs(t.last_message_id || t.id)) / 3_600_000;
    if (idleHours > maxAgeHours) out.push({ id: t.id, name: t.name ?? null, parent: t.parent_id ?? null, idleHours: Math.round(idleHours * 10) / 10 });
  }
  return out;
}

export type DiscordFetch = (path: string) => Promise<unknown>;

export function botFetch(token: string, fetchImpl: typeof fetch = fetch): DiscordFetch {
  return async (path) => {
    const res = await fetchImpl(`https://discord.com/api/v10${path}`, { headers: { Authorization: `Bot ${token}` } });
    if (!res.ok) throw new Error(`discord ${res.status}`);
    return res.json();
  };
}

export async function queryStaleThreads(call: DiscordFetch, guildId: string, nowMs: number, maxAgeHours = 24): Promise<StaleThread[]> {
  const me = (await call("/users/@me")) as { id: string };
  const active = (await call(`/guilds/${guildId}/threads/active`)) as { threads: DiscordThread[] };
  return findStaleThreads(active.threads, me.id, nowMs, maxAgeHours);
}
