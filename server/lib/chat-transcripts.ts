/**
 * The engine's own copy of a chat: the session transcripts each CLI writes
 * outside `topics.db`. Only "delete forever" removes them.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface EngineSession {
  engine: string;
  sessionId: string;
}

export interface TranscriptHomes {
  /** Claude Code config folders (`~/.claude`, `CLAUDE_CONFIG_DIR`). */
  claude: string[];
  codex: string;
  jcode: string;
  /** Topics' own hard links to Claude transcripts (`transcript-keeper.ts`); null when there is no on-disk DB. */
  keeper: string | null;
}

export function defaultTranscriptHomes(keeper: string | null, env: NodeJS.ProcessEnv = process.env, home = homedir()): TranscriptHomes {
  const claude = [join(home, ".claude")];
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  if (custom) claude.push(custom.replace(/^~(?=\/|$)/, home));
  return {
    claude: [...new Set(claude)],
    codex: env.CODEX_HOME || join(home, ".codex"),
    jcode: join(home, ".jcode"),
    keeper,
  };
}

/** A session id becomes a file name: nothing but these characters ever does. */
const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{7,127}$/;

/** `topics` is the native runtime: its only copy of a conversation is the database. */
const DATABASE_ONLY = new Set(["topics"]);
const FILE_ENGINES = new Set(["claude-code", "codex", "jcode"]);

/** The engines of these sessions whose own copy Topics does not know how to remove. */
export function unreachableEngines(sessions: readonly EngineSession[]): string[] {
  return [...new Set(sessions.map((s) => s.engine).filter((e) => !FILE_ENGINES.has(e) && !DATABASE_ONLY.has(e)))].sort();
}

/** Names inside `dir`; an absent folder is empty, any other failure is an error (it could be hiding a transcript). */
function list(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

function claudePaths(home: string, id: string): string[] {
  const out: string[] = [];
  const projects = join(home, "projects");
  for (const dir of list(projects)) {
    for (const name of [`${id}.jsonl`, `${id}.jsonl.gz`, id]) {
      const path = join(projects, dir, name);
      if (existsSync(path)) out.push(path);
    }
  }
  for (const path of [join(home, "file-history", id), join(home, "session-env", id), join(home, "debug", `${id}.txt`)]) {
    if (existsSync(path)) out.push(path);
  }
  for (const name of list(join(home, "todos"))) {
    if (name.startsWith(id)) out.push(join(home, "todos", name));
  }
  return out;
}

function codexPaths(sessionsDir: string, id: string, depth = 0): string[] {
  const out: string[] = [];
  for (const name of list(sessionsDir)) {
    const path = join(sessionsDir, name);
    if (depth < 3) {
      let isDir = false;
      try { isDir = statSync(path).isDirectory(); } catch { continue; }
      if (isDir) { out.push(...codexPaths(path, id, depth + 1)); continue; }
    }
    if (name.startsWith("rollout-") && (name.endsWith(`-${id}.jsonl`) || name.endsWith(`-${id}.jsonl.gz`))) out.push(path);
  }
  return out;
}

/** Every file or folder on disk that holds one of these sessions. */
export function transcriptPaths(homes: TranscriptHomes, sessions: readonly EngineSession[]): string[] {
  const out = new Set<string>();
  for (const { engine, sessionId } of sessions) {
    if (!SESSION_ID.test(sessionId)) continue;
    if (engine === "claude-code") {
      for (const home of homes.claude) for (const p of claudePaths(home, sessionId)) out.add(p);
      if (homes.keeper) {
        const kept = join(homes.keeper, `${sessionId}.jsonl`);
        if (existsSync(kept)) out.add(kept);
      }
    } else if (engine === "codex") {
      for (const p of codexPaths(join(homes.codex, "sessions"), sessionId)) out.add(p);
    } else if (engine === "jcode") {
      const dir = join(homes.jcode, "sessions");
      for (const name of list(dir)) if (name.startsWith(`${sessionId}.`)) out.add(join(dir, name));
    }
  }
  return [...out];
}

/**
 * Drops the lines of a shared prompt history that belong to these sessions.
 * Other sessions keep appending to it: what arrived while it was being
 * rewritten is read again and carried over, right before the swap.
 */
function scrubHistory(file: string, ids: readonly string[]): void {
  if (!existsSync(file)) return;
  const scrubbed = (text: string) => text.split("\n").filter((line) => !ids.some((id) => line.includes(`"${id}"`))).join("\n");
  let read = readFileSync(file, "utf8");
  if (scrubbed(read) === read) return;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, scrubbed(read), { mode: statSync(file).mode });
  for (let now = readFileSync(file, "utf8"); now !== read; now = readFileSync(file, "utf8")) {
    // Only an append can be carried over; any other rewrite is scrubbed from the start.
    if (now.startsWith(read)) appendFileSync(tmp, scrubbed(now.slice(read.length)));
    else writeFileSync(tmp, scrubbed(now));
    read = now;
  }
  renameSync(tmp, file);
}

/** Removes every transcript of these sessions. Throws naming the first path that would not go. */
export async function removeTranscripts(
  homes: TranscriptHomes,
  sessions: readonly EngineSession[],
  discard: (path: string) => Promise<void>,
): Promise<void> {
  for (const path of transcriptPaths(homes, sessions)) await discard(path);
  const ids = sessions.map((s) => s.sessionId).filter((id) => SESSION_ID.test(id));
  if (ids.length) {
    for (const home of homes.claude) scrubHistory(join(home, "history.jsonl"), ids);
    scrubHistory(join(homes.codex, "history.jsonl"), ids);
  }
  const left = transcriptPaths(homes, sessions);
  if (left.length) throw new Error(`still on disk: ${left[0]}`);
}
