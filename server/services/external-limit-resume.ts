/**
 * external-limit-resume.ts - resume the Claude Code terminal sessions that
 * stopped on the plan's usage limit, once the limit has reset.
 *
 * Topics already resumes its OWN chats (`providers/claude/usage-limit.ts` +
 * the boot resume sweep). A `claude` started by hand in a terminal is
 * invisible to that path: it ends on "You've hit your limit" and waits for a
 * person to type "continue". This sweep reads the transcript census, finds
 * those, and sends one `claude -p --resume` per stop after the reset.
 *
 * Costly by nature (a real paid turn), so it is OFF unless
 * `TOPICS_RESUME_EXTERNAL_LIMITS=1`. Guards: the stop is at least 20 minutes
 * old (a live session may restart on its own) and at most 48 hours old, the
 * reset named in the message has passed, a spend limit is never resumed
 * (spending is a person's decision), each stop is resumed ONCE, and a round
 * resumes at most a few sessions.
 */
import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseClaudeUsageLimit } from "../providers/claude/usage-limit";

export const QUIET_MS = 20 * 60_000;
export const MAX_AGE_MS = 48 * 3600_000;
export const MAX_PER_ROUND = 3;
const TAIL_BYTES = 64 * 1024;
const SPEND_LIMIT = /spend limit/i;
export const RESUME_PROMPT =
  "The usage limit has reset: resume exactly where you stopped, without redoing what is already done. End the turn as usual.";

export interface StoppedSession {
  sessionId: string;
  cwd: string;
  /** When the limit message was written (epoch ms). */
  stopMs: number;
  /** When the plan opens again (epoch ms). */
  resetMs: number;
}

/** Pure: the limit stop a transcript tail ends with, or null. */
export function parseLimitStop(tail: string, sessionId: string): StoppedSession | null {
  const lines = tail.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: Record<string, unknown>;
    try { e = JSON.parse(lines[i]!); } catch { continue; }
    if (e.type !== "assistant" && e.type !== "user") continue;
    // The newest message decides: anything after the limit means it went on.
    if (e.type !== "assistant" || e.isApiErrorMessage !== true || e.entrypoint !== "cli") return null;
    const content = (e.message as { content?: unknown } | undefined)?.content;
    const text = Array.isArray(content)
      ? content.map((c) => (c && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join(" ")
      : String(content ?? "");
    if (SPEND_LIMIT.test(text)) return null;
    const stopMs = Date.parse(String(e.timestamp ?? ""));
    const cwd = typeof e.cwd === "string" ? e.cwd : "";
    if (!Number.isFinite(stopMs) || !cwd) return null;
    const limit = parseClaudeUsageLimit(text, stopMs);
    return limit ? { sessionId, cwd, stopMs, resetMs: limit.untilMs } : null;
  }
  return null;
}

function readTail(file: string): string {
  const size = statSync(file).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.alloc(size - start);
    readSync(fd, chunk, 0, chunk.length, start);
    const text = chunk.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** Disk scan: stopped terminal sessions under `projectsDir`, oldest stop first. */
export function findStoppedSessions(projectsDir: string, nowMs: number): StoppedSession[] {
  const out: StoppedSession[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(projectsDir); } catch { return out; }
  for (const d of dirs) {
    let files: string[] = [];
    try { files = readdirSync(join(projectsDir, d)).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      const path = join(projectsDir, d, f);
      try {
        const idle = nowMs - statSync(path).mtimeMs;
        if (idle < QUIET_MS || idle > MAX_AGE_MS) continue;
        const stop = parseLimitStop(readTail(path), f.slice(0, -".jsonl".length));
        if (stop) out.push(stop);
      } catch { /* a transcript being written: look again next round */ }
    }
  }
  return out.sort((a, b) => a.stopMs - b.stopMs);
}

export interface ExternalLimitResumeDeps {
  projectsDir?: string;
  /** Session ids Topics owns: those resume through the chat path. */
  knownSessionIds: () => Iterable<string>;
  /** Sends the resume turn; resolves true when the CLI accepted it. */
  resume: (s: StoppedSession) => Promise<boolean>;
  /** Where the "already resumed" memory lives. */
  statePath: string;
  now?: () => number;
  log?: (msg: string) => void;
}

function loadDone(path: string): Record<string, number> {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, number>; } catch { return {}; }
}

/** One round: resumes the stopped sessions whose reset has passed. Returns the ids resumed. */
export async function runExternalLimitResume(deps: ExternalLimitResumeDeps): Promise<string[]> {
  const now = (deps.now ?? Date.now)();
  const log = deps.log ?? (() => undefined);
  const known = new Set(deps.knownSessionIds());
  const done = loadDone(deps.statePath);
  const resumed: string[] = [];
  for (const s of findStoppedSessions(deps.projectsDir ?? join(homedir(), ".claude", "projects"), now)) {
    if (resumed.length >= MAX_PER_ROUND) break;
    if (known.has(s.sessionId) || s.resetMs > now || done[s.sessionId] === s.stopMs) continue;
    // Marked before sending: a turn that dies half way must not be paid again every round.
    done[s.sessionId] = s.stopMs;
    for (const [id, stop] of Object.entries(done)) if (now - stop > MAX_AGE_MS) delete done[id];
    try {
      mkdirSync(dirname(deps.statePath), { recursive: true });
      writeFileSync(deps.statePath, JSON.stringify(done));
    } catch (err) {
      log(`state not written, skipping ${s.sessionId}: ${(err as Error).message}`);
      continue;
    }
    if (await deps.resume(s)) {
      resumed.push(s.sessionId);
      log(`resumed ${s.sessionId} in ${s.cwd}`);
    }
  }
  return resumed;
}
