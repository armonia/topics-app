/**
 * THE DIGEST AS TEXT: numbered so a short reply can name what it answers.
 *
 * Groups are numbered G, their items G.K with K from 1 to 9; a tenth item of a
 * group opens a new group number under the same name. Within one local day a
 * number keeps meaning the same item: the previous state of that day is read
 * first, and its numbers are never handed to anything else.
 */
import { localClock } from "../schedule/deliver/settings";
import { optionLabel, type DigestItem } from "./items";
import type { DigestEntry, DigestState, EntryKind } from "./state";

export const MAX_ROW_CHARS = 170;
export const REPLY_HINT = 'Reply: "ok" = all recommended · "2.1 no: reason" · "1.1 2" = second option';

export interface RenderOptions {
  now: Date;
  tz: string | null;
  maxDecisions: number;
  maxLines: number;
  /** The last digest sent; its numbers are reused when it is from the same local day. */
  previous: DigestState | null;
}

export interface RenderedDigest { text: string; map: DigestEntry[]; day: string }

const clip = (line: string, max = MAX_ROW_CHARS) => (line.length > max ? `${line.slice(0, max - 3).trimEnd()}...` : line);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const parseN = (n: string) => n.split(".").map(Number) as [number, number];
const byNumber = (a: { n: string }, b: { n: string }) => {
  const [ag, ak] = parseN(a.n);
  const [bg, bk] = parseN(b.n);
  return ag - bg || ak - bk;
};

function kindsOf(items: readonly DigestItem[], maxDecisions: number): Map<string, EntryKind> {
  const kinds = new Map<string, EntryKind>();
  let decisions = 0;
  for (const item of items) {
    if (item.source === "job") kinds.set(item.key, "info");
    else if (item.source === "card" && item.options.length && decisions < maxDecisions) { kinds.set(item.key, "decision"); decisions++; }
    else kinds.set(item.key, "queued");
  }
  return kinds;
}

/** Numbers for `ordered`, reusing `previous` (same day only) and never reusing a number it gave out. */
export function assignNumbers(ordered: ReadonlyArray<{ key: string; group: string }>, previous: readonly DigestEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set(previous.map((e) => e.n));
  const before = new Map(previous.map((e) => [e.key, e.n]));
  const groupNumbers = new Map<string, number[]>();
  let maxGroup = 0;
  const remember = (group: string, g: number) => {
    const list = groupNumbers.get(group) ?? [];
    if (!list.includes(g)) list.push(g);
    groupNumbers.set(group, list.sort((a, b) => a - b));
    maxGroup = Math.max(maxGroup, g);
  };
  for (const e of previous) remember(e.group, parseN(e.n)[0]);
  for (const { key, group } of ordered) {
    const kept = before.get(key);
    if (kept) { out.set(key, kept); continue; }
    let given: string | null = null;
    for (const g of groupNumbers.get(group) ?? []) {
      for (let k = 1; k <= 9 && !given; k++) if (!used.has(`${g}.${k}`)) given = `${g}.${k}`;
      if (given) break;
    }
    if (!given) { maxGroup += 1; remember(group, maxGroup); given = `${maxGroup}.1`; }
    used.add(given);
    out.set(key, given);
  }
  return out;
}

function stamp(now: Date, tz: string | null): { label: string; day: string } {
  const { minute, day } = localClock(now, tz);
  const [, month, date] = day.split("-");
  const hh = String(Math.floor(minute / 60)).padStart(2, "0");
  const mm = String(minute % 60).padStart(2, "0");
  return { label: `${date}/${month} ${hh}:${mm}`, day };
}

function decisionLines(entry: DigestEntry, item: DigestItem): string[] {
  const head = item.question && item.question !== item.title ? `${entry.n} ${item.title}: ${item.question}` : `${entry.n} ${item.title}`;
  const tail = item.recommended ? ` (recommended: ${optionLabel(item.recommended)})` : "";
  const options = item.options.map((o, i) => `${i + 1}) ${optionLabel(o)}`).join(" · ");
  return [clip(head), `    ${clip(options, MAX_ROW_CHARS - 4 - tail.length)}${tail}`];
}

export function renderDigest(items: readonly DigestItem[], opts: RenderOptions): RenderedDigest {
  const { label, day } = stamp(opts.now, opts.tz);
  const kinds = kindsOf(items, opts.maxDecisions);
  const rank: Record<EntryKind, number> = { decision: 0, queued: 1, info: 2 };
  const ordered = [...items].sort((a, b) => rank[kinds.get(a.key)!] - rank[kinds.get(b.key)!]);
  const previous = opts.previous && opts.previous.day === day ? opts.previous.map : [];
  const numbers = assignNumbers(ordered, previous);

  const map: DigestEntry[] = ordered.map((item) => ({
    n: numbers.get(item.key)!, key: item.key, group: item.group, title: item.title, kind: kinds.get(item.key)!, source: item.source,
    signature: item.signature, options: item.options, recommended: item.recommended,
    taskId: item.taskId, projectId: item.projectId, askId: item.askId,
  }));
  const itemOf = new Map(items.map((i) => [i.key, i]));
  const decisions = map.filter((e) => e.kind === "decision").sort(byNumber);
  const queued = map.filter((e) => e.kind === "queued").sort(byNumber);
  const info = map.filter((e) => e.kind === "info").sort(byNumber);

  const header = `Digest ${label} · ${plural(decisions.length, "decision")} · ${queued.length} queued`;
  const decisionBlock: string[] = [];
  let lastGroup: number | null = null;
  for (const e of decisions) {
    const g = parseN(e.n)[0];
    if (g !== lastGroup) { decisionBlock.push(clip(`${g} ${e.group}`)); lastGroup = g; }
    decisionBlock.push(...decisionLines(e, itemOf.get(e.key)!));
  }
  const infoLine = info.length
    ? clip(`Automations failing: ${info.length} (${info.map((e) => `${e.n} ${e.title}`).join(", ")})`)
    : null;

  const top = [header, ""];
  if (decisionBlock.length) top.push(...decisionBlock, "");
  const bottom: string[] = [];
  if (infoLine) bottom.push(infoLine);
  bottom.push(REPLY_HINT);

  let queuedBlock: string[] = [];
  if (queued.length) {
    const rows = queued.map((e) => clip(`${e.n} ${e.title} · ${e.group}`));
    // The queued rows give way first: they are the part a reply can live without.
    const budget = opts.maxLines - top.length - bottom.length - 2;
    const shown = rows.length <= budget ? rows : [...rows.slice(0, Math.max(0, budget - 1)), `... +${rows.length - Math.max(0, budget - 1)} more in the app`];
    queuedBlock = [`Queued (${queued.length}), reply with the number:`, ...shown, ""];
  }
  let lines = [...top, ...queuedBlock, ...bottom];
  if (lines.length > opts.maxLines) lines = [...lines.slice(0, Math.max(1, opts.maxLines - 2)), "... more in the app", REPLY_HINT];
  return { text: lines.join("\n"), map, day };
}
