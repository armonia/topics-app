/**
 * The channels of a project as the column and the reading take them from the
 * channel service's own file, read-only: who wrote, what the agent answered,
 * whether it is answering. Nothing here writes to a channel.
 *
 * `turns` keeps every message received; `chat_log` keeps both sides, answers
 * included, for a couple of days. A service with neither gives nothing.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import type { ChannelConversation, ChannelLine } from "../../shared/channel-column";

const ARRIVALS_MAX = 99;
const LINES_MAX = 200;
/** Two agents that hear the same channel both log a message, a moment apart. */
const SAME_MS = 5_000;
/** The name the service signs its own notices with. */
const SERVICE_NAME = "Sistema"; // allow-italian: the channel service's wire value

export interface ChannelFacts { service: string; last: number; state: "working" | "failed" | null; arrivals: number[] }
export interface ChannelHealth { ok: boolean; text: string }

const base = (channel: string) => channel.split(":")[0]!;
const columnsOf = (db: Database, table: string) => new Set((db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name));

/** Null: the file is not there or cannot be read, which is not the same as a quiet channel. */
export function readChannelFacts(path: string, chats: readonly string[]): Map<string, ChannelFacts> | null {
  if (!existsSync(path)) return null;
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const turns = columnsOf(db, "turns");
    if (!turns.has("chat") || !turns.has("created")) return null;
    const status = turns.has("status") ? "status" : "'done'";
    const kind = turns.has("chat_type") ? "coalesce(chat_type, '')" : "''";
    const some = chats.map(() => "?").join(",");
    // One pass for all of them: a query per channel reads the whole table each time.
    const rows = db.query(`SELECT chat, channel, created, ${status} AS status, ${kind} AS kind, coalesce(json_extract(meta, '$.owner'), 0) AS own FROM turns WHERE chat IN (${some}) ORDER BY id`)
      .all(...chats) as { chat: string; channel: string | null; created: number | null; status: string; kind: string; own: number }[];
    const answered = columnsOf(db, "chat_log").has("t")
      ? new Map((db.query(`SELECT chat, max(t) AS t FROM chat_log WHERE chat IN (${some}) GROUP BY chat`).all(...chats) as { chat: string; t: number }[]).map((r) => [r.chat, Number(r.t) || 0]))
      : new Map<string, number>();
    const out = new Map<string, ChannelFacts>();
    for (const row of rows) {
      const created = Number(row.created) || 0;
      const arrivals = out.get(row.chat)?.arrivals ?? [];
      if (created > 0 && row.kind !== "cron" && !row.own) arrivals.push(created);
      out.set(row.chat, {
        service: base(row.channel ?? ""),
        last: Math.max(created, answered.get(row.chat) ?? 0),
        state: row.status === "pending" ? "working" : row.status === "failed" ? "failed" : null,
        arrivals: arrivals.slice(-ARRIVALS_MAX),
      });
    }
    return out;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** What moves when a message arrives, an answer goes out or a turn ends. Empty: nothing to read. */
export function feedSignature(path: string): string {
  if (!existsSync(path)) return "";
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const turns = columnsOf(db, "turns");
    if (!turns.has("id")) return "";
    const last = (db.query("SELECT max(id) AS id FROM turns").get() as { id: number | null }).id ?? 0;
    const open = turns.has("status") ? (db.query("SELECT group_concat(id) AS ids FROM turns WHERE id > ? AND status = 'pending'").get(last - 500) as { ids: string | null }).ids ?? "" : "";
    const said = columnsOf(db, "chat_log").has("t") ? (db.query("SELECT max(rowid) AS n FROM chat_log").get() as { n: number | null }).n ?? 0 : 0;
    return `${last}|${open}|${said}`;
  } catch {
    return "";
  } finally {
    db?.close();
  }
}

const SERVICES = ["discord", "whatsapp", "telegram", "slack"];

/** The service says in words what is wrong: it is about the services it names, or about all of them. */
export function channelIsDown(service: string, health: ChannelHealth | null): boolean {
  if (!health || health.ok) return false;
  const words = health.text.toLowerCase();
  const named = SERVICES.filter((name) => words.includes(name));
  return named.length === 0 || named.includes(service);
}

/** `Ada`, `Ada (999) bot`, `Capo (1) proprietario`: the name a person reads, and what the rest says of it. */
function signature(who: string): { who: string; by: ChannelLine["by"] } {
  const m = /^(.*?) \([^()]*\)( \w+)?$/.exec(who);
  if (!m) return { who, by: who === SERVICE_NAME ? "service" : "agent" };
  return { who: m[1]!, by: m[2]?.trim() === "bot" ? "agent" : "person" };
}

/** One channel, oldest first: both sides as far back as the answers are kept, before that what was received. */
export function readChannelConversation(path: string, chat: string, limit = LINES_MAX): ChannelConversation {
  const none: ChannelConversation = { lines: [], answersFrom: null, answering: null, link: null };
  if (!existsSync(path) || !chat) return none;
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const turns = columnsOf(db, "turns");
    const lines: ChannelLine[] = [];
    if (columnsOf(db, "chat_log").has("t")) {
      const rows = db.query("SELECT rowid AS id, channel, thread, t, who, text FROM chat_log WHERE chat = ? ORDER BY t DESC, rowid DESC LIMIT ?").all(chat, limit * 2) as { id: number; channel: string; thread: string | null; t: number; who: string; text: string }[];
      const heard = new Map<string, { t: number; channel: string }>();
      for (const r of rows.reverse()) {
        const twin = heard.get(r.text);
        if (twin && twin.channel !== r.channel && Math.abs(r.t - twin.t) < SAME_MS) continue;
        heard.set(r.text, { t: r.t, channel: r.channel });
        lines.push({ id: `l${r.id}`, ...signature(String(r.who)), text: String(r.text), t: Number(r.t), thread: r.thread || null });
      }
    }
    const answersFrom = lines[0]?.t ?? null;
    const received = turns.has("chat_type") ? "AND coalesce(chat_type, '') <> 'cron'" : "";
    const before = db.query(`SELECT id, thread, text, created, json_extract(meta, '$.sender_name') AS sender FROM turns WHERE chat = ? AND created < ? ${received} ORDER BY id DESC LIMIT ?`)
      .all(chat, answersFrom ?? Number.MAX_SAFE_INTEGER, Math.max(0, limit - lines.length)) as { id: number; thread: string | null; text: string; created: number; sender: string | null }[];
    const older = before.reverse().map((r): ChannelLine => ({ id: `t${r.id}`, who: r.sender ? String(r.sender) : "", by: "person", text: String(r.text).slice(0, 2000), t: Number(r.created), thread: r.thread || null }));
    const last = turns.has("status") ? db.query("SELECT status, json_extract(meta, '$.agent') AS agent FROM turns WHERE chat = ? ORDER BY id DESC LIMIT 1").get(chat) as { status: string; agent: string | null } | null : null;
    const known = columnsOf(db, "threads").has("link") ? db.query("SELECT link FROM threads WHERE chat = ? AND link LIKE 'https://%' ORDER BY rowid DESC LIMIT 1").get(chat) as { link: string } | null : null;
    return {
      lines: [...older, ...lines].slice(-limit),
      answersFrom,
      answering: last?.status === "pending" ? last.agent ?? "" : null,
      // A thread's address is its channel's with the last part changed.
      link: known ? known.link.replace(/\/[^/]+\/?$/, `/${encodeURIComponent(chat)}`) : null,
    };
  } catch {
    return none;
  } finally {
    db?.close();
  }
}
