/**
 * What one engine did, one JSON line per call, and how two recordings are
 * compared: everything a run cannot repeat (temporary paths, shas, clocks) is
 * numbered in order of appearance when the file is read back.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";

export interface Entry {
  file: string;
  /** Order of the call. */
  n: number;
  /** An equal call of the same instance was still running: which of the two answers first is chance. */
  overlaps: boolean;
  instance: number;
  op: string;
  args: unknown;
  /** What the ported code asked of the outside, in order: its git commands first of all. */
  asks: unknown[];
  log: unknown[];
  result?: unknown;
  threw?: string;
}

/** A line written after its call had answered (a beat of the waiting land). */
interface Late { late: true; instance: number; ask: unknown }
interface Header { header: true; tmp: string[]; startedAt: number }

const LOG = process.env.TOPICS_PARITY_LOG;
const live = new WeakSet<Entry>();
const running = new Map<string, number>();
const current = new AsyncLocalStorage<Entry | undefined>();
let calls = 0;
let headed = false;

function write(line: Entry | Late): void {
  if (!LOG) return;
  if (!headed) {
    headed = true;
    const header: Header = { header: true, tmp: [...new Set([tmpdir(), realpathSync(tmpdir())])], startedAt: Date.now() };
    appendFileSync(LOG, `${JSON.stringify(header)}\n`);
  }
  appendFileSync(LOG, `${JSON.stringify(line)}\n`);
}

/** The data of a value: functions named, sets as lists, errors as their message. */
export function plain(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "function") return "<function>";
    if (v instanceof Set) return [...v];
    if (v instanceof Error) return messageOf(v);
    return typeof v === "string" ? v.toWellFormed() : v;
  })) as unknown;
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs `work` as the call `entry`, so that what it asks is written on that line. */
export const within = <T>(entry: Entry | undefined, work: () => T): T => current.run(entry, work);

/** The call being made right now. */
export const underway = (): Entry | undefined => current.getStore();

/** One call of the ported code. A call made inside another one gets no line of its own: what it asks goes on the outer one's. */
export function record<T>(instance: number, op: string, args: unknown[], work: (entry: Entry) => T): T {
  const outer = current.getStore();
  if (outer && live.has(outer)) return work(outer);
  const entry: Entry = { file: basename(Bun.main), n: ++calls, overlaps: false, instance, op, args: plain(args), asks: [], log: [] };
  const key = JSON.stringify([instance, op, entry.args]);
  entry.overlaps = (running.get(key) ?? 0) > 0;
  running.set(key, (running.get(key) ?? 0) + 1);
  live.add(entry);
  const close = (outcome: { result: unknown } | { threw: string }) => {
    live.delete(entry);
    running.set(key, running.get(key)! - 1);
    write(Object.assign(entry, outcome));
  };
  let answer: T;
  try {
    answer = within(entry, () => work(entry));
  } catch (e) {
    close({ threw: messageOf(e) });
    throw e;
  }
  if (!(answer instanceof Promise)) {
    close({ result: plain(answer) });
    return answer;
  }
  return answer.then(
    (value: unknown) => { close({ result: plain(value) }); return value; },
    (e: unknown) => { close({ threw: messageOf(e) }); throw e; },
  ) as T;
}

/** `reading`: a question whose number depends on the clock once its call has answered; it is then left out. */
export function asked(instance: number, ask: unknown[], reading = false): void {
  const entry = current.getStore();
  if (entry && live.has(entry)) entry.asks.push(plain(ask));
  else if (!reading) write({ late: true, instance, ask: plain(ask) });
}

export function logged(instance: number, message: string, error: unknown): void {
  const line = error === undefined ? message : [message, messageOf(error)];
  const entry = current.getStore();
  if (entry && live.has(entry)) entry.log.push(plain(line));
  else write({ late: true, instance, ask: ["log", line] });
}

const DAY = 24 * 60 * 60_000;

/** Numbers what two runs cannot share. One instance per recording. */
class Names {
  private shas: string[] = [];
  private ids: string[] = [];
  private dirs: string[] = [];
  constructor(private readonly header: Header) {}

  private isNow = (ms: number): boolean => Math.abs(ms - this.header.startedAt) < DAY;

  /** A sha and its abbreviations are one commit. */
  private sha(text: string): string {
    let at = this.shas.findIndex((known) => known.startsWith(text) || text.startsWith(known));
    if (at < 0) at = this.shas.push(text) - 1;
    else if (text.length > this.shas[at]!.length) this.shas[at] = text;
    return `<sha ${at + 1}, ${text.length} long>`;
  }

  /** `name` ends with the six random characters of `mkdtemp`, or carries `-wt` after them: a worktree made next to it. */
  private dir(name: string): string {
    const beside = name.endsWith("-wt") ? "-wt" : "";
    const made = name.slice(0, name.length - beside.length);
    let at = this.dirs.indexOf(made);
    if (at < 0) at = this.dirs.push(made) - 1;
    return `<tmp>/${made.slice(0, -6)}<${at + 1}>${beside}`;
  }

  /** A random id, whole: left to `sha`, the groups in its middle would stay as they are. */
  private id(text: string): string {
    let at = this.ids.indexOf(text);
    if (at < 0) at = this.ids.push(text) - 1;
    return `<id ${at + 1}>`;
  }

  text(value: string): string {
    let out = value;
    // The longest first: on macOS one of the two is the tail of the other.
    for (const tmp of [...this.header.tmp].sort((a, b) => b.length - a.length)) out = out.replaceAll(tmp, "<tmp>");
    return out
      .replace(/<tmp>\/([^/\s'"`:)]{7,})/g, (_all, name: string) => this.dir(name))
      .replace(/\.discarded-\d+-[0-9a-z]+/g, ".discarded-<run>")
      .replace(/\b\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)/g, (iso) => (this.isNow(Date.parse(iso)) ? "<time>" : iso))
      // npm names its log after the clock.
      .replace(/\b\d{4}-\d\d-\d\dT\d\d_\d\d_\d\d_\d{3}Z-debug/g, "<time>-debug")
      .replace(/(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![0-9a-f])/g, (uuid) => this.id(uuid))
      .replace(/\b1\d{12}\b/g, (ms) => (this.isNow(Number(ms)) ? "<ms>" : ms))
      .replace(/(?<![A-Za-z0-9<])[0-9a-f]{7,64}(?![A-Za-z0-9])/g, (hex) => this.sha(hex));
  }

  value(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (typeof value === "number") return value > DAY && this.isNow(value) ? "<ms>" : value;
    if (Array.isArray(value)) return value.map((v) => this.value(v));
    if (value === null || typeof value !== "object") return value;
    const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return Object.fromEntries(fields.map(([key, v]) => [key, this.value(v)]));
  }
}

/** The recording at `path`, ready to be compared with another engine's. */
export function readRecording(path: string): { entries: unknown[]; late: unknown[] } {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Header | Entry | Late);
  const header = lines.find((l): l is Header => "header" in l);
  if (!header) return { entries: [], late: [] };
  const entries = lines.filter((l): l is Entry => "op" in l).sort((a, b) => a.n - b.n);
  // Equal calls that ran together: the answers are the same set, whoever got which.
  const twins = Map.groupBy(entries, (e) => JSON.stringify([e.instance, e.op, e.args]));
  for (const group of twins.values()) {
    if (!group.some((e) => e.overlaps)) continue;
    const answers = group.map(({ asks, log, result, threw }) => ({ asks, log, result, threw }));
    answers.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    group.forEach((entry, i) => Object.assign(entry, answers[i]));
  }
  const names = new Names(header);
  return {
    entries: entries.map((e) => names.value(e)),
    late: lines.filter((l): l is Late => "late" in l).map((l) => names.value(l)),
  };
}
