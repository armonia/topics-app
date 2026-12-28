/**
 * The Usage page's one reading (`shared/quota-use.ts`, USAGE-40).
 *
 * The points are the rises of the quota history; each hour's are split across
 * that hour's Claude calls by weight (`splitPoints`, as the project meter
 * does), except in the account view, where the history itself names who paid.
 * A day is made of whole hours, so the points and the calls of an hour are
 * always on the same side of its edge and the four views cannot drift apart.
 *
 * A day that is over does not change: it is counted once and kept
 * (`quota-use-days.ts`), and a run counts only today. Reading the transcripts
 * of 30 days every time took more than five minutes on a busy Mac (2026-12-28).
 */
import type { Database } from "bun:sqlite";
import {
  PACE_MAX_AGE_MS, PACE_MIN_HOURS, QUOTA_USE_DAYS, wholeShares,
  type QuotaUse, type QuotaUseDay, type QuotaUseDays, type QuotaUsePace, type QuotaUsePart, type QuotaUsePartKind, type QuotaUseRow, type QuotaUseRowKind,
} from "../../shared/quota-use";
import { onClaudePlan } from "../../shared/provider-labels";
import { deviceTimeZone, startOfDayMs } from "../lib/device-time-zone";
import { HOUR_MS, authorIndex, quotaRises, readHistory, splitPoints, usageHistoryFile, type QuotaHistorySample, type QuotaRise } from "./person-usage";
import { collectProjectCalls, type QuotaCall, type TranscriptFile } from "./project-calls";
import { buildFolderResolver } from "./project-folders";
import type { DayStore, QuotaUseCell, QuotaUseDayBook } from "./quota-use-days";

export type QuotaUseBook = Record<QuotaUseDays, QuotaUse>;

export interface QuotaUseOptions {
  now?: number;
  historyFile?: string;
  listTranscripts?: () => TranscriptFile[];
  worktreesRoot?: string;
  timeZone?: string;
  /** Where closed days are kept; without one every day is counted again. */
  store?: DayStore | null;
  /** Closed days the very first run counts, the newest first; the next run takes all the others at once. */
  firstDays?: number;
}

const TOP_PARTS = 3;
const TOP_CHATS = 5;
const DAY_MS = 24 * HOUR_MS;
/** A day closes an hour after its end: the last lines of a transcript are written by then. */
const CLOSE_AFTER_MS = HOUR_MS;
/** The first run after an install covers the week the page opens on: 98 s on a busy Mac, 2026-12-28. */
export const FIRST_DAYS = 7;
const hourOf = (ms: number) => Math.floor(ms / HOUR_MS);

/** One name per model: no context mark, no date, no vendor in front. Null for no model. */
export function modelKey(model: string | null): string | null {
  const id = (model ?? "").trim().toLowerCase();
  if (!id) return null;
  const at = id.lastIndexOf("claude-");
  return (at < 0 ? id : id.slice(at)).split(/[[@:]/)[0]!.replace(/-v\d+$/, "").replace(/-\d{8}$/, "");
}

interface Named extends QuotaCall { person: string | null; request: string | null; requestText: string }

/** Every call with its author and request, as `person-usage.ts` finds them. */
function withAuthors(db: Database, calls: QuotaCall[], sinceMs: number, untilMs: number): Named[] {
  const { authorAt } = authorIndex(db, sinceMs, untilMs);
  const records = new Map((db.query("SELECT id, author_person_id pid, label, purpose FROM usage_records WHERE timestamp > ? AND timestamp <= ? AND measured = 1")
    .all(sinceMs, untilMs) as Array<{ id: string; pid: string | null; label: string | null; purpose: string | null }>).map((r) => [r.id, r]));
  return calls.map((c) => {
    const record = c.asked?.recordId ? records.get(c.asked.recordId) : undefined;
    const mark = c.asked && !record?.pid ? authorAt(c.asked.sessionKey, c.asked.atMs) : null;
    return {
      ...c, person: record?.pid ?? mark?.personId ?? null, request: mark?.messageId ?? null,
      requestText: mark?.text || record?.label?.trim() || record?.purpose || "",
    };
  });
}

interface Tally { key: string | null; kind: QuotaUsePartKind; name: string; points: number }
interface Group { kind: QuotaUseRowKind; key: string | null; name: string; points: number; calls: number | null; lastAtMs: number | null; parts: Map<string, Tally>; chats: Map<string, number> }

const byPoints = (a: { points: number; key: string | null }, b: { points: number; key: string | null }) =>
  b.points - a.points || ((a.key ?? "") < (b.key ?? "") ? -1 : (a.key ?? "") > (b.key ?? "") ? 1 : 0);

class View {
  readonly groups = new Map<string, Group>();
  of(kind: QuotaUseRowKind, key: string | null, name: string, calls: number | null): Group {
    const id = `${kind}\u0000${key ?? ""}`;
    let g = this.groups.get(id);
    if (!g) this.groups.set(id, (g = { kind, key, name, points: 0, calls, lastAtMs: null, parts: new Map(), chats: new Map() }));
    return g;
  }
  rows(total: number, titles: Map<string, string>, order: (parts: Tally[]) => Tally[] = (p) => p.sort(byPoints)): QuotaUseRow[] {
    // Named rows by weight, then what has no name, then what nobody saw.
    const rank = { item: 0, none: 1, unseen: 2 };
    const groups = [...this.groups.values()].sort((a, b) => rank[a.kind] - rank[b.kind] || byPoints(a, b));
    const shares = wholeShares(groups.map((g) => g.points * 1000), total * 1000);
    return groups.flatMap((g, i): QuotaUseRow[] => {
      const share = shares[i]!;
      if (share === 0) return [];
      return [{
        kind: g.kind, key: g.key, name: g.name, points: share / 1000, parts: partsOf(order([...g.parts.values()]), share),
        lastAtMs: g.lastAtMs, calls: g.calls,
        chats: [...g.chats].map(([key, points]) => ({ key, points })).sort(byPoints).slice(0, TOP_CHATS)
          .map((c) => ({ topicId: c.key, title: titles.get(c.key) ?? "", points: Math.round(c.points * 1000) / 1000 })),
      }];
    });
  }
}

function put(g: Group, id: string, part: Omit<Tally, "points">, points: number): void {
  const t = g.parts.get(id) ?? { ...part, points: 0 };
  t.points += points;
  g.parts.set(id, t);
}

/** The heaviest parts and one `rest`, adding up to the row. */
function partsOf(list: Tally[], share: number): QuotaUsePart[] {
  const kept = list.length <= TOP_PARTS + 1 ? list : list.slice(0, TOP_PARTS);
  const rest = list.slice(kept.length);
  const all = [...kept.map((p) => ({ ...p, count: 1 })), ...(rest.length ? [{ kind: "rest" as const, key: null, name: "", points: rest.reduce((s, p) => s + p.points, 0), count: rest.length }] : [])];
  const shares = wholeShares(all.map((p) => p.points * 1000), share);
  return all.map((p, i) => ({ kind: p.kind, key: p.key, name: p.name, points: shares[i]! / 1000, count: p.count }));
}

const baseName = (path: string | null) => (path ?? "").replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? "";

interface Day { startMs: number; endMs: number }

/** The calls of one day folded into cells: what the four views need and no more. */
function countDay(day: Day, calls: Named[], rises: QuotaRise[]): QuotaUseDayBook {
  const inside = (ms: number) => hourOf(ms) >= hourOf(day.startMs) && hourOf(ms) < hourOf(day.endMs);
  const cells = new Map<string, QuotaUseCell>();
  const seen = new Set<number>();
  for (const c of calls) {
    if (!inside(c.ts)) continue;
    if (c.weight > 0) seen.add(hourOf(c.ts));
    const model = modelKey(c.model);
    const id = [c.projectId, c.family, c.chatId, model, c.person, c.request ?? c.requestText].map((v) => v ?? "").join("\u0000");
    let cell = cells.get(id);
    if (!cell) {
      cells.set(id, (cell = {
        project: c.projectId, projectName: c.projectId ? baseName(c.projectPath) || c.projectId : "", hand: c.family === "personal", chat: c.chatId,
        model, person: c.person, request: c.request, requestText: c.requestText, points: 0, calls: 0, lastAtMs: 0,
      }));
    }
    cell.points += c.points ?? 0;
    cell.calls += 1;
    cell.lastAtMs = Math.max(cell.lastAtMs, c.ts);
  }
  const book: QuotaUseDayBook = { v: 1, startMs: day.startMs, total: 0, unseen: 0, unseenLastMs: null, cells: [...cells.values()] };
  for (const r of rises) {
    if (!inside(r.tMs)) continue;
    book.total += r.points;
    if (seen.has(hourOf(r.tMs))) continue;
    book.unseen += r.points;
    book.unseenLastMs = Math.max(book.unseenLastMs ?? 0, r.tMs);
  }
  return book;
}

function readWindow(days: QuotaUseDays, sinceMs: number, untilMs: number, books: QuotaUseDayBook[], rises: QuotaRise[], names: Names): Pick<QuotaUse, "days" | "sinceMs" | "total" | "views"> {
  const views = { project: new View(), account: new View(), model: new View(), person: new View() };
  const lastResets = new Map<string, number>();
  for (const r of rises) lastResets.set(r.account, r.resets);
  let total = 0;
  for (const r of rises) {
    if (hourOf(r.tMs) < hourOf(sinceMs) || hourOf(r.tMs) >= hourOf(untilMs)) continue;
    total += r.points;
    const g = views.account.of("item", r.account, r.account, null);
    g.points += r.points;
    g.lastAtMs = Math.max(g.lastAtMs ?? 0, r.tMs);
    const kind = r.resets === lastResets.get(r.account) ? "current" : "before";
    put(g, kind, { kind, key: null, name: "" }, r.points);
  }
  for (const book of books) {
    for (const c of book.cells) {
      const add = (g: Group) => { g.points += c.points; g.calls! += c.calls; g.lastAtMs = Math.max(g.lastAtMs ?? 0, c.lastAtMs); return g; };
      const project = add(views.project.of(c.project ? "item" : "none", c.project, c.projectName, 0));
      const by = c.hand ? "hand" : "auto";
      put(project, by, { kind: by, key: null, name: "" }, c.points);
      if (c.chat && c.project) project.chats.set(c.chat, (project.chats.get(c.chat) ?? 0) + c.points);
      const model = add(views.model.of(c.model ? "item" : "none", c.model, c.model ?? "", 0));
      put(model, c.project ?? "", { kind: c.project ? "project" : "none", key: c.project, name: c.projectName }, c.points);
      const person = add(views.person.of(c.person ? "item" : "none", c.person, c.person ? names.people.get(c.person) ?? c.person : "", 0));
      const request = c.request ?? c.requestText;
      put(person, request, { kind: request ? "request" : "none", key: c.request, name: c.requestText }, c.points);
    }
    if (book.unseen <= 0) continue;
    for (const view of [views.project, views.model, views.person]) {
      const g = view.of("unseen", null, "", null);
      g.points += book.unseen;
      g.lastAtMs = Math.max(g.lastAtMs ?? 0, book.unseenLastMs ?? 0);
    }
  }
  const fixed = (kinds: QuotaUsePartKind[]) => (parts: Tally[]) => parts.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
  return {
    days, sinceMs, total: Math.round(total * 1000) / 1000,
    views: {
      project: views.project.rows(total, names.chats, fixed(["auto", "hand"])),
      account: views.account.rows(total, names.chats, fixed(["current", "before"])),
      model: views.model.rows(total, names.chats),
      person: views.person.rows(total, names.chats),
    },
  };
}

interface Names { people: Map<string, string>; chats: Map<string, string> }

/** The last seven days, each against the same day of the four weeks before. */
function weekOf(now: number, zone: string, rises: QuotaRise[], reads: number[]): QuotaUseDay[] {
  const between = (from: number, to: number) => rises.reduce((s, r) => (r.tMs >= from && r.tMs < to ? s + r.points : s), 0);
  return Array.from({ length: 7 }, (_, i): QuotaUseDay => {
    const back = 6 - i;
    const dayMs = startOfDayMs(now, back, zone);
    const end = back === 0 ? now + 1 : startOfDayMs(now, back - 1, zone);
    const past: number[] = [];
    for (let week = 1; week <= 4; week++) {
      const from = startOfDayMs(now, back + 7 * week, zone);
      const to = back === 0 ? from + (now - dayMs) : startOfDayMs(now, back - 1 + 7 * week, zone);
      // A day nobody read, or cut by the first reading, says nothing about what is usual.
      if (reads.length === 0 || reads[0]! > from || !reads.some((t) => t >= from && t < from + DAY_MS)) continue;
      past.push(between(from, to));
    }
    const mean = past.length ? past.reduce((s, v) => s + v, 0) / past.length : null;
    return { dayMs, used: Math.round(between(dayMs, end) * 1000) / 1000, usual: mean === null ? null : Math.round(mean * 1000) / 1000, weeks: past.length };
  });
}

function paceOf(now: number, rises: QuotaRise[], reads: number[]): QuotaUsePace {
  const from = now - DAY_MS;
  const points = rises.reduce((s, r) => (r.tMs > from ? s + r.points : s), 0);
  const recent = reads.filter((t) => t > from && t <= now);
  const hoursRead = new Set(recent.map(hourOf)).size;
  const lastReadMs = reads.length ? reads[reads.length - 1]! : null;
  return {
    pointsPerHour: Math.round((points / 24) * 1000) / 1000, hoursRead, lastReadMs,
    reliable: hoursRead >= PACE_MIN_HOURS && lastReadMs !== null && now - lastReadMs <= PACE_MAX_AGE_MS,
  };
}

/** When a Claude week was read, ms, oldest first. */
function readTimes(history: QuotaHistorySample[], now: number): number[] {
  return history.filter((l) => l.t * 1000 <= now && Object.entries(l.s ?? {}).some(([k, v]) => k.startsWith("claude|") && k.endsWith("|7d") && Number.isFinite(v)))
    .map((l) => l.t * 1000).sort((a, b) => a - b);
}

/** The days of the longest window, newest first: today, then the ones already over. */
function daysOf(now: number, zone: string): Day[] {
  return Array.from({ length: 30 }, (_, back) => ({ startMs: startOfDayMs(now, back, zone), endMs: back === 0 ? (hourOf(now) + 1) * HOUR_MS : startOfDayMs(now, back - 1, zone) }));
}

/** The day kept from before, when it is still what the history says. */
function kept(store: DayStore | null, day: Day, rises: QuotaRise[]): QuotaUseDayBook | null {
  const book = store?.read(day.startMs) ?? null;
  if (!book) return null;
  const total = rises.reduce((s, r) => (hourOf(r.tMs) >= hourOf(day.startMs) && hourOf(r.tMs) < hourOf(day.endMs) ? s + r.points : s), 0);
  return Math.abs(total - book.total) < 0.001 ? book : null;
}

export function quotaUse(db: Database, o: QuotaUseOptions = {}): QuotaUseBook {
  const now = o.now ?? Date.now();
  const zone = o.timeZone ?? deviceTimeZone();
  const store = o.store ?? null;
  const days = daysOf(now, zone);
  const history = readHistory(o.historyFile ?? usageHistoryFile());
  const reads = history ? readTimes(history, now) : [];
  const out = {} as QuotaUseBook;
  if (!history || reads.length === 0) {
    const none = { at: now, read: false, readFromMs: null, pendingDays: 0, total: 0, week: [], pace: paceOf(now, [], []) };
    for (const n of QUOTA_USE_DAYS) out[n] = { days: n, sinceMs: days[n - 1]!.startMs, ...none, views: { project: [], account: [], model: [], person: [] } };
    return out;
  }
  const rises = quotaRises(history, startOfDayMs(now, 34, zone), now);
  const books: Array<QuotaUseDayBook | null> = days.map((d, i) => (i === 0 ? null : kept(store, d, rises)));
  // Today and the newest days not kept yet, counted together: their calls are read in one pass.
  // The rest goes in a single pass: every pass reads again the transcripts still being written.
  const fresh = books.every((b) => b === null);
  const missing = days.map((_, i) => i).filter((i) => !books[i]).slice(0, 1 + (fresh && o.firstDays !== undefined ? o.firstDays : days.length));
  const oldest = days[missing[missing.length - 1]!]!;
  const sinceMs = hourOf(oldest.startMs) * HOUR_MS - 1;
  const perHour = new Map<number, number>();
  for (const r of rises) perHour.set(hourOf(r.tMs), (perHour.get(hourOf(r.tMs)) ?? 0) + r.points);
  const claude = collectProjectCalls(db, buildFolderResolver(db, o.worktreesRoot), { sinceMs, untilMs: now, listTranscripts: o.listTranscripts })
    // A GPT turn took nothing from a Claude week.
    .filter((c) => c.model === null || onClaudePlan("topics", c.model));
  const calls = withAuthors(db, splitPoints(claude, perHour), sinceMs, now);
  for (const i of missing) {
    const book = countDay(days[i]!, calls, rises);
    books[i] = book;
    if (i > 0 && now >= days[i]!.endMs + CLOSE_AFTER_MS) store?.write(book);
  }
  const map = (sql: string) => new Map((db.query(sql).all() as Array<{ id: string; name: string | null }>).map((r) => [r.id, r.name ?? ""]));
  const names: Names = { people: map("SELECT id, display_name name FROM people"), chats: map("SELECT id, name FROM topics") };
  const shared = { at: now, read: true, readFromMs: reads[0]!, week: weekOf(now, zone, rises, reads), pace: paceOf(now, rises, reads) };
  // Counted without a gap from today back: a window never adds up days around a hole.
  const gap = books.indexOf(null);
  const counted = gap < 0 ? books.length : gap;
  for (const n of QUOTA_USE_DAYS) {
    const have = Math.min(n, counted);
    const list = books.slice(0, have).reverse() as QuotaUseDayBook[];
    out[n] = { ...readWindow(n, days[have - 1]!.startMs, days[0]!.endMs, list, rises, names), sinceMs: days[n - 1]!.startMs, pendingDays: n - have, ...shared };
  }
  return out;
}
