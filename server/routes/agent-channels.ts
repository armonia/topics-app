/**
 * `GET /api/agent-channels` - the titles of the Discord and WhatsApp chats the
 * agents answer in, keyed by chat id: `{ titles: { "<chat id>": "#lotto-siti" } }`.
 *
 * The agents' chats are named after the raw chat id («Gruppo 1564…»); the
 * channel bridge (jarvis-channels) already knows each chat's title, in the
 * `chat_title` of its turns. This route reads it, read-only, so the Agents
 * view can say the channel's name instead of a number.
 *
 * No database there (another machine, a fresh install): an empty map, never
 * an error, and the view keeps the stored names.
 */
import { openChannelsDb } from "../services/channels-db";
import type { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { readAgentActivity, readAgentTurns, readChannelMessages, type AgentActivityRow, type AgentTurn } from "../services/agent-activity";
import { osservatoreDaDispositivo, vedeProgetto, visibilitaDi } from "../lib/project-visibility";
import { readAgents, registryHome } from "../agents/registry";
import { channelIsDown, feedSignature, readChannelConversation, readChannelFacts, type ChannelHealth } from "../services/channel-feed";
import { readChannelHealth } from "../services/channel-health";
import { readChannelPlacesById } from "../services/channel-place";
import { channelsDbPath } from "../services/channels-db-path";
import { botFetch, queryStaleThreads } from "../services/stale-threads";
import type { ChannelColumn, ChannelColumnRow } from "../../shared/channel-column";
import type { AppContext, RouteHandler } from "../types";

export { channelsDbPath };

const CACHE_MS = 60_000;

/** The channel names the bridge recorded on its turns (empty when the column or the file is missing). */
export function readTurnChannels(path: string): string[] {
  if (!existsSync(path)) return [];
  const db = openChannelsDb(path);
  try {
    const hasChannel = (db.query("PRAGMA table_info(turns)").all() as { name: string }[]).some((c) => c.name === "channel");
    if (!hasChannel) return [];
    return (db.query("SELECT DISTINCT channel FROM turns WHERE channel IS NOT NULL AND channel <> ''").all() as { channel: string }[]).map((r) => r.channel);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * The last non-empty title of every chat and of every thread inside it. A
 * thread is keyed `<chat>:<thread>`; a chat with no thread (and the chat's
 * latest title, as a fallback for a thread the bridge never titled) is keyed
 * by the bare `<chat>`.
 */
export function readChannelTitles(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const db = openChannelsDb(path);
  try {
    const out: Record<string, string> = {};
    const titled = `json_extract(meta, '$.chat_title') <> ''`;
    const hasThread = (db.query("PRAGMA table_info(turns)").all() as { name: string }[]).some((c) => c.name === "thread");
    const chats = db.query(
      `SELECT chat, json_extract(meta, '$.chat_title') AS title FROM turns
       WHERE id IN (SELECT max(id) FROM turns WHERE ${titled} GROUP BY chat)`,
    ).all() as { chat: string; title: string | null }[];
    for (const r of chats) if (r.title) out[r.chat] = r.title;
    if (!hasThread) return out;
    // The bare chat prefers its own un-threaded turns over a thread's title.
    const bare = db.query(
      `SELECT chat, json_extract(meta, '$.chat_title') AS title FROM turns
       WHERE (thread IS NULL OR thread = '')
         AND id IN (SELECT max(id) FROM turns WHERE ${titled} AND (thread IS NULL OR thread = '') GROUP BY chat)`,
    ).all() as { chat: string; title: string | null }[];
    for (const r of bare) if (r.title) out[r.chat] = r.title;
    const threads = db.query(
      `SELECT chat, thread, json_extract(meta, '$.chat_title') AS title FROM turns
       WHERE thread IS NOT NULL AND thread <> ''
         AND id IN (SELECT max(id) FROM turns WHERE ${titled} AND thread IS NOT NULL AND thread <> '' GROUP BY chat, thread)`,
    ).all() as { chat: string; thread: string; title: string | null }[];
    for (const r of threads) if (r.title) out[`${r.chat}:${r.thread}`] = r.title;
    // Threads the bridge opened itself for a new conversation (its `threads`
    // table, 09/11) have a title before anyone answers in them.
    for (const r of openedThreads(db)) out[`${r.chat}:${r.thread}`] ??= r.title;
    // A thread says the channel it lives in: «#pm-jarvis › Migrazione siti».
    for (const key of Object.keys(out)) {
      const [chat, thread] = key.split(":");
      const parent = thread ? out[chat] : undefined;
      if (parent && out[key] !== parent && !out[key].startsWith(`${parent} › `)) out[key] = `${parent} › ${out[key].replace(/^#/, "")}`;
    }
    return out;
  } catch {
    return {};
  } finally {
    db.close();
  }
}

export type OpenedThread = { chat: string; thread: string; title: string; link: string; card: string | null };

function openedThreads(db: Database): OpenedThread[] {
  const has = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get();
  if (!has) return [];
  return db.query("SELECT chat, thread, title, link, card FROM threads ORDER BY rowid").all() as OpenedThread[];
}

/** The Discord threads tied to a card (by full id or 8-char prefix), newest last. */
export function readCardThreads(path: string, cardId: string): OpenedThread[] {
  if (!existsSync(path) || !cardId) return [];
  const db = openChannelsDb(path);
  try {
    return openedThreads(db).filter((t) => !!t.card && (cardId.startsWith(t.card) || t.card.startsWith(cardId)));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

type ChannelsContext = Pick<AppContext, "json"> & Partial<Pick<AppContext, "db" | "projectStore" | "requestIdentity">>;
interface ChannelsSources { health: () => Promise<ChannelHealth | null>; agentName: (id: string) => string }

export function createAgentChannelsRouter(ctx: ChannelsContext, path: () => string = () => channelsDbPath(), sources: ChannelsSources = {
  health: () => readChannelHealth(registryHome()),
  agentName: (id) => readAgents(registryHome()).find((agent) => agent.id === id)?.name ?? id,
}): RouteHandler {
  let cache: { at: number; signature: string; titles: Record<string, string> } | null = null;
  let activityCache: { at: number; rows: AgentActivityRow[]; turns: AgentTurn[] } | null = null;
  let placesCache: { at: number; places: ReturnType<typeof readChannelPlacesById> } | null = null;
  // Every window asks at the same moment, when a channel moves: one reading answers them all.
  let factsCache: { key: string; facts: ReturnType<typeof readChannelFacts> } | null = null;
  const factsNow = (chats: string[]) => {
    const signature = feedSignature(path());
    const key = `${path()}|${signature}|${chats.join()}`;
    if (!signature || factsCache?.key !== key) factsCache = { key, facts: readChannelFacts(path(), chats) };
    return factsCache.facts;
  };
  /**
   * The names of the last minute. `drawn`: the channels about to be shown. One with no name in hand is read again as
   * soon as the service's file has moved: linked a moment ago, it would say «unnamed» for the rest of the minute.
   */
  const titlesNow = (drawn: string[] = []): Record<string, string> => {
    if (cache && Date.now() - cache.at <= CACHE_MS) {
      const { titles, signature } = cache;
      if (drawn.every((chat) => titles[chat]) || feedSignature(path()) === signature) return titles;
    }
    cache = { at: Date.now(), signature: feedSignature(path()), titles: readChannelTitles(path()) };
    return cache.titles;
  };
  const placesNow = () => (placesCache && Date.now() - placesCache.at <= CACHE_MS ? placesCache : (placesCache = { at: Date.now(), places: readChannelPlacesById(path()) })).places;
  /** The linked channels, each marked with whether the asker may see its project. */
  const linked = (req: Request): { projectPath: string; chat: string; seen: boolean }[] => {
    const asker = osservatoreDaDispositivo(ctx.db as never, ctx.requestIdentity?.(req)?.deviceId ?? null);
    return (ctx.projectStore?.list() ?? []).filter((project) => !project.archived).flatMap((project) => (project.channelChats ?? []).map((chat) => ({ projectPath: project.path, chat, seen: vedeProgetto(asker, visibilitaDi(project)) })));
  };
  return async function agentChannelsRouter(_req, _url, pathname, method) {
    // `GET /api/agent-channels/column`: the channels under the projects the asker sees. A channel the service says
    // nothing of keeps its row: it is down, not gone.
    if (pathname === "/api/agent-channels/column" && method === "GET") {
      const mine = linked(_req).filter((link) => link.seen);
      if (mine.length === 0) return ctx.json({ rows: [] } satisfies ChannelColumn);
      const facts = factsNow(mine.map((link) => link.chat));
      const health = await sources.health();
      const titles = titlesNow(mine.map((link) => link.chat));
      const rows = mine.map(({ projectPath, chat }): ChannelColumnRow => {
        const fact = facts?.get(chat);
        const service = fact?.service ?? "";
        const down = facts === null || channelIsDown(service, health);
        return {
          projectPath, chat, service, name: titles[chat] ?? null, last: fact?.last ?? 0, state: down ? null : fact?.state ?? null, arrivals: fact?.arrivals ?? [],
          down, why: down && health && !health.ok ? (health.lost || health.text).replace(/^[^\p{L}\p{N}]+/u, "") : null,
        };
      });
      return ctx.json({ rows } satisfies ChannelColumn);
    }
    // `GET /api/agent-channels/conversation?chat=<id>`: both sides of one channel. One that sits only under projects
    // the asker cannot see does not exist for them.
    if (pathname === "/api/agent-channels/conversation" && method === "GET") {
      const chat = _url.searchParams.get("chat") ?? "";
      const links = linked(_req).filter((link) => link.chat === chat);
      if (links.length > 0 && !links.some((link) => link.seen)) return ctx.json({ error: "unknown channel" }, 404);
      const talk = readChannelConversation(path(), chat);
      if (!talk) return ctx.json({ error: "the channel service's data cannot be read" }, 503);
      const places = placesNow();
      return ctx.json({
        ...talk,
        answering: talk.answering === null ? null : talk.answering && sources.agentName(talk.answering),
        lines: talk.lines.map((line) => (line.thread ? { ...line, thread: places[`${chat}:${line.thread}`]?.thread ?? line.thread } : line)),
      });
    }
    // `GET /api/agent-channels/card/<id>`: the Discord threads opened for that card, with their links.
    const card = /^\/api\/agent-channels\/card\/([\w-]+)$/.exec(pathname);
    if (card && method === "GET") return ctx.json({ threads: readCardThreads(path(), card[1]) });
    // `GET /api/agent-channels/stale-threads?guild=<id>&maxAgeHours=<n>`: bot-owned Discord threads left idle.
    // Token from DISCORD_BOT_TOKEN, no built-in guild: without both it answers 400 and touches nothing.
    if (pathname === "/api/agent-channels/stale-threads" && method === "GET") {
      const token = process.env.DISCORD_BOT_TOKEN;
      const guild = _url.searchParams.get("guild");
      if (!token || !guild) return ctx.json({ error: "DISCORD_BOT_TOKEN and ?guild= are required" }, 400);
      const max = Number(_url.searchParams.get("maxAgeHours") ?? 24);
      try {
        return ctx.json({ stale: await queryStaleThreads(botFetch(token), guild, Date.now(), Number.isFinite(max) ? max : 24) });
      } catch (e) {
        return ctx.json({ error: `discord query failed: ${(e as Error).message}` }, 502);
      }
    }
    // `GET /api/agent-channels/messages?chat=<id>&limit=<n>`: the latest messages received in one chat.
    if (pathname === "/api/agent-channels/messages" && method === "GET") {
      const limit = Number(_url.searchParams.get("limit") ?? 50);
      return ctx.json({ messages: readChannelMessages(path(), _url.searchParams.get("chat") ?? "", Number.isFinite(limit) ? limit : 50) });
    }
    // `GET /api/agent-channels/places`: the server/channel/thread each chat lives in — the Agents
    // channel tree (Configure › Canali e chat) groups chats under their Discord server with it.
    if (pathname === "/api/agent-channels/places" && method === "GET") {
      return ctx.json({ places: placesNow() });
    }
    // `GET /api/agent-channels/activity`: what each agent handled in the last 7 days, per channel.
    if (pathname === "/api/agent-channels/activity" && method === "GET") {
      if (!activityCache || Date.now() - activityCache.at > CACHE_MS) activityCache = { at: Date.now(), rows: readAgentActivity(path()), turns: readAgentTurns(path()) };
      return ctx.json({ days: 7, rows: activityCache.rows, turns: activityCache.turns });
    }
    if (pathname !== "/api/agent-channels" || method !== "GET") return null;
    return ctx.json({ titles: titlesNow() });
  };
}
