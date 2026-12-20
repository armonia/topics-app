/**
 * TOOL USAGE: which tool sources the recorded sessions of the last 30 days
 * called (CTX-TOOLS-01). A transcript is read once: its set of called tool
 * names is cached under the file's path, size and mtime, and a file that has
 * not changed is never opened again. The scan runs in rounds with a cap on
 * files, in the background; a request only reads the cache.
 */
import { createReadStream } from "fs";
import { createInterface } from "readline";
import { listTranscriptsAsync, mcpServerOf, type TranscriptFile } from "./startup";
import { USAGE_WINDOW_DAYS } from "../../shared/tool-sources";

const DAY_MS = 86_400_000;

/** The tool names a transcript called, `Skill:<name>` for a skill, and the entryPoint that wrote it. */
export interface FileUsage {
  size: number;
  mtimeMs: number;
  session: string;
  names: string[];
  entryPoint: string | null;
}

export type ReadUsage = (path: string) => Promise<{ names: string[]; entryPoint: string | null }>;

const COMMAND_NAME = /<command-name>\s*\/?([\w.:-]+)\s*<\/command-name>/;

/** Reads one transcript line by line; only the lines that can hold a call are parsed. */
export const readTranscriptUsage: ReadUsage = async (path) => {
  const names = new Set<string>();
  let entryPoint: string | null = null;
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (entryPoint === null) {
        const m = /"entrypoint":"([^"]+)"/.exec(line);
        if (m) entryPoint = m[1]!;
      }
      if (line.includes('"tool_use"')) {
        let parsed: { message?: { content?: unknown } };
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const content = parsed.message?.content;
        if (!Array.isArray(content)) continue;
        for (const block of content as { type?: string; name?: string; input?: { skill?: unknown } }[]) {
          if (block?.type !== "tool_use" || typeof block.name !== "string") continue;
          names.add(block.name);
          if (block.name === "Skill" && typeof block.input?.skill === "string") names.add(`Skill:${block.input.skill}`);
        }
      } else if (line.includes("<command-name>")) {
        const m = COMMAND_NAME.exec(line.replace(/\\"/g, '"'));
        if (m) names.add(`Skill:${m[1]}`);
      }
    }
  } finally {
    rl.close();
  }
  return { names: [...names], entryPoint };
};

/** The source keys one tool name counts for. `gateways` are the configured servers whose tools are `mcp__<gateway>__<child>__<tool>`. */
export function sourceKeysOf(name: string, gateways: ReadonlySet<string>): string[] {
  if (name.startsWith("Skill:")) return [`skill:${name.slice("Skill:".length)}`];
  const server = mcpServerOf(name);
  if (!server) return [`builtin:${name}`];
  const keys = [`server:${server}`];
  if (gateways.has(server)) {
    const child = name.slice(`mcp__${server}__`.length).split("__")[0];
    if (child && name.split("__").length > 3) keys.push(`child:${server}/${child}`);
  }
  return keys;
}

export interface UsageSummary {
  /** Sessions in the window. */
  sessions: number;
  /** Per source key: sessions that called it. */
  counts: Map<string, number>;
  /** Files known but not yet scanned. */
  pending: number;
}

export class ToolUsageIndex {
  private readonly files = new Map<string, FileUsage>();
  private listing: TranscriptFile[] = [];

  constructor(
    private readonly projectsHome: () => string,
    private readonly read: ReadUsage = readTranscriptUsage,
    /** Files read per round: the scan never holds the machine for long. */
    private readonly maxPerRound = 15,
    private readonly now: () => number = Date.now,
  ) {}

  private inWindow(): TranscriptFile[] {
    const since = this.now() - USAGE_WINDOW_DAYS * DAY_MS;
    return this.listing.filter((f) => f.mtimeMs >= since);
  }

  private stale(f: TranscriptFile): boolean {
    const hit = this.files.get(f.path);
    return !hit || hit.mtimeMs !== f.mtimeMs || hit.size !== f.size;
  }

  /** One round: relists the folder (stat only) and reads at most `maxPerRound` new or changed files, newest first. Returns how many it read. */
  async scanRound(): Promise<number> {
    this.listing = await listTranscriptsAsync(this.projectsHome());
    const window = this.inWindow();
    const todo = window.filter((f) => this.stale(f)).slice(0, this.maxPerRound);
    let read = 0;
    for (const f of todo) {
      try {
        const { names, entryPoint } = await this.read(f.path);
        this.files.set(f.path, { size: f.size, mtimeMs: f.mtimeMs, session: f.session, names, entryPoint });
        read++;
      } catch {
        // Gone or unreadable: it is retried on the next round, while it is listed.
      }
    }
    const listed = new Set(this.listing.map((f) => f.path));
    for (const path of this.files.keys()) if (!listed.has(path)) this.files.delete(path);
    return read;
  }

  /** The cache only: no file is opened. A session recorded under two folders counts once. */
  summary(gateways: ReadonlySet<string>): UsageSummary {
    const window = this.inWindow();
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    let pending = 0;
    for (const f of window) {
      if (seen.has(f.session)) continue;
      seen.add(f.session);
      const hit = this.files.get(f.path);
      if (!hit || this.stale(f)) {
        pending++;
        if (!hit) continue;
      }
      const keys = new Set(hit.names.flatMap((n) => sourceKeysOf(n, gateways)));
      for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return { sessions: seen.size, counts, pending };
  }

  /** The newest listed transcripts, for the route to measure the startup weights from. */
  newest(limit: number): TranscriptFile[] {
    return this.listing.slice(0, limit);
  }
}
