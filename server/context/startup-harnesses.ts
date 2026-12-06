/**
 * What a new session reads before its first word, for the harnesses other than
 * Claude Code (CTX-START-03), in the same layer model as `startup.ts`.
 *
 * - Topics' own engine: exact, from the envelope Topics assembled for the turn.
 * - Codex: from the rollout of a session (`<codex home>/sessions/**\/rollout-*.jsonl`),
 *   which carries the instructions, the first messages and the first token count.
 * - jcode: from its session records when they carry the request; otherwise null,
 *   and the page shows what is missing instead of a number.
 *
 * None of these harnesses has a documented lever for a layer, so no layer here
 * carries a `deny`, and the page draws no switch for them.
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";
import type { ContextEnvelope } from "../../shared/context-envelope";
import { STARTUP_GROUPS, type Startup, type StartupGroup, type StartupLayer, type StartupLayerKind } from "../../shared/harness-startup";
import { CHARS_PER_TOKEN, scaleToTotal } from "./startup";

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const asString = (v: unknown): string => (typeof v === "string" ? v : "");
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A rule contradiction already found by the existing check, with the files it names. */
export interface RuleConflict {
  text: string;
  sources: string[];
}

interface Piece {
  id: string;
  group: StartupGroup;
  kind: StartupLayerKind;
  label: string;
  chars: number;
  ratio: keyof typeof CHARS_PER_TOKEN;
  path?: string;
}

/** Layers from pieces, rescaled to `exact` when known; every conflict is shown on the layer whose file it names. */
function buildStartup(
  head: Pick<Startup, "harness" | "session" | "at" | "cwd" | "version" | "model">,
  pieces: Piece[],
  exact: number | null,
  conflicts: RuleConflict[],
): Startup {
  const kept = pieces.filter((p) => p.chars > 0);
  const estimates = kept.map((p) => p.chars / CHARS_PER_TOKEN[p.ratio]);
  const tokens = exact === null ? estimates.map((e) => Math.round(e)) : scaleToTotal(estimates, exact);
  const layers = kept.map((p, i): StartupLayer => {
    const layer: StartupLayer = { id: p.id, group: p.group, kind: p.kind, label: p.label, chars: p.chars, tokens: tokens[i]! };
    if (p.path) layer.path = p.path;
    const mine = conflicts.filter((c) => c.sources.some((s) => (p.path && s.includes(basename(p.path))) || s.includes(p.label))).map((c) => c.text);
    if (mine.length) layer.conflicts = mine;
    return layer;
  });
  layers.sort((a, b) => STARTUP_GROUPS.indexOf(a.group) - STARTUP_GROUPS.indexOf(b.group) || b.tokens - a.tokens);
  return { ...head, total: exact ?? tokens.reduce((a, b) => a + b, 0), estimated: exact === null, layers };
}

// ── Topics' own engine ──────────────────────────────────────────────────────

const BLOCK_PLACEMENT: Record<string, { group: StartupGroup; kind: StartupLayerKind }> = {
  memory: { group: "memory", kind: "memory-index" },
  prompt: { group: "instructions", kind: "instruction-file" },
  template: { group: "instructions", kind: "instruction-file" },
  file: { group: "instructions", kind: "instruction-file" },
  pinned: { group: "instructions", kind: "instruction-file" },
  synthetic: { group: "harness", kind: "harness" },
};

/**
 * The startup of a turn Topics assembled itself. The characters are exact (the
 * text sent), the total is the count the engine recorded for that turn.
 * `toolsChars` is the size of the tool list offered on the turn (`options.tools`):
 * it travels beside the envelope, so the caller hands it in. Agent personas
 * (base, rules, agent) are not part of a topic turn, so they have no layer here.
 */
export function measureNative(envelope: ContextEnvelope, conflicts: RuleConflict[] = [], toolsChars = 0): Startup {
  const pieces: Piece[] = envelope.systemBlocks
    .filter((b) => b.enabled && b.injectedByTopicsApp)
    .map((b) => {
      const place = BLOCK_PLACEMENT[b.category] ?? BLOCK_PLACEMENT.synthetic!;
      return { id: `native:${b.id}`, group: place.group, kind: place.kind, label: b.label, chars: b.content.length, ratio: "instructions" as const, ...(b.sourceUri ? { path: b.sourceUri } : {}) };
    });
  pieces.push({ id: "native:tools", group: "tools", kind: "builtin-tools", label: "tools", chars: toolsChars, ratio: "tools" });
  const history = envelope.history.reduce((n, m) => n + asString((m as { content?: unknown }).content).length, 0);
  pieces.push({ id: "prompt", group: "prompt", kind: "prompt", label: "prompt", chars: history + envelope.userMessage.content.length, ratio: "prose" });
  const total = envelope.diagnostics.totalTokens;
  return buildStartup(
    { harness: "topics", session: envelope.topicId, at: new Date(envelope.diagnostics.assembledAt).toISOString(), cwd: envelope.sessionMeta?.workingDir ?? null, version: null, model: envelope.sessionMeta?.modelName ?? null },
    pieces,
    total > 0 ? total : null,
    conflicts,
  );
}

// ── Codex ───────────────────────────────────────────────────────────────────

const MAX_HEAD_LINES = 400;

/** First lines of a rollout up to the first token count or the end of the first turn; the file can be large. */
export async function readRolloutHead(path: string): Promise<Json[]> {
  const lines: Json[] = [];
  const stream = createReadStream(path, { encoding: "utf8", highWaterMark: 256 * 1024 });
  let carry = "";
  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      const parts = (carry + chunk).split("\n");
      carry = parts.pop() ?? "";
      for (const part of parts) {
        let line: Json | null = null;
        try { line = asObject(JSON.parse(part)); } catch { /* partial or foreign line */ }
        if (!line) continue;
        lines.push(line);
        const kind = asObject(line.payload)?.type;
        // Stop at the first real count, or when the first turn ends without one
        // (a null `info` is common): the rest of the file adds nothing to the startup.
        if (line.type === "event_msg" && ((kind === "token_count" && asObject(asObject(line.payload)?.info)) || kind === "task_complete")) return lines;
        if (lines.length >= MAX_HEAD_LINES) return lines;
      }
    }
  } finally {
    stream.destroy();
  }
  return lines;
}

const messageText = (payload: Json): string =>
  asArray(payload.content).map((c) => asString(asObject(c)?.text)).join("");

/** The startup of a Codex session from the head of its rollout; null when it carries no instructions or messages. */
export function measureCodexRollout(lines: Json[], session = "", conflicts: RuleConflict[] = []): Startup | null {
  const meta = asObject(lines.find((l) => l.type === "session_meta")?.payload) ?? {};
  const pieces: Piece[] = [];
  const base = asString(asObject(meta.base_instructions)?.text) || asString(meta.instructions);
  if (base) pieces.push({ id: "harness", group: "harness", kind: "harness", label: "harness", chars: base.length, ratio: "prose" });
  let prompt = false;
  for (const line of lines) {
    const p = asObject(line.payload);
    if (line.type === "response_item" && p?.type === "additional_tools") {
      const chars = JSON.stringify(p.tools ?? []).length;
      pieces.push({ id: "codex:tools", group: "tools", kind: "builtin-tools", label: "tools", chars, ratio: "tools" });
      continue;
    }
    if (line.type !== "response_item" || !p || p.type !== "message") continue;
    const text = messageText(p);
    if (!text) continue;
    const role = asString(p.role);
    const fileMatch = /^#\s*AGENTS\.md instructions(?:\s+for\s+(\S+))?/.exec(text);
    if (fileMatch || text.startsWith("<user_instructions>")) {
      const dir = fileMatch?.[1] ?? asString(meta.cwd);
      pieces.push({ id: `instructions:${dir || pieces.length}`, group: "instructions", kind: "instruction-file", label: "AGENTS.md", chars: text.length, ratio: "instructions", ...(dir ? { path: join(dir, "AGENTS.md") } : {}) });
    } else if (role === "developer" || text.startsWith("<environment_context>")) {
      pieces.push({ id: `harness:${pieces.length}`, group: "harness", kind: "harness", label: "harness", chars: text.length, ratio: "prose" });
    } else if (role === "user" && !prompt) {
      prompt = true;
      pieces.push({ id: "prompt", group: "prompt", kind: "prompt", label: "prompt", chars: text.length, ratio: "prose" });
    }
  }
  if (!pieces.length) return null;
  // Same-group harness pieces fold into one layer.
  const folded = pieces.filter((p) => p.kind !== "harness");
  const harnessChars = pieces.filter((p) => p.kind === "harness").reduce((n, p) => n + p.chars, 0);
  if (harnessChars) folded.unshift({ id: "harness", group: "harness", kind: "harness", label: "harness", chars: harnessChars, ratio: "prose" });
  const count = lines
    .map((l) => asObject(l.payload))
    .find((p) => p?.type === "token_count" && asObject(p.info));
  const usage = asObject(asObject(asObject(count?.info)?.last_token_usage) ?? asObject(asObject(count?.info)?.total_token_usage));
  const exact = typeof usage?.input_tokens === "number" && usage.input_tokens > 0 ? usage.input_tokens : null;
  const context = asObject(lines.find((l) => l.type === "turn_context")?.payload);
  return buildStartup(
    { harness: "codex", session: session || asString(meta.id), at: asString(meta.timestamp) || asString(lines[0]?.timestamp) || null, cwd: asString(meta.cwd) || null, version: asString(meta.cli_version) || null, model: asString(context?.model) || null },
    folded,
    exact,
    conflicts,
  );
}

export interface RolloutFile { path: string; session: string; mtimeMs: number }

/** Rollouts under `<codex sessions>/YYYY/MM/DD`, newest first. */
export function listRollouts(root: string, limit = 50): RolloutFile[] {
  const out: RolloutFile[] = [];
  const dirs = (dir: string): string[] => { try { return readdirSync(dir).sort().reverse(); } catch { return []; } };
  for (const y of dirs(root)) for (const m of dirs(join(root, y))) for (const d of dirs(join(root, y, m))) {
    for (const name of dirs(join(root, y, m, d))) {
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      const path = join(root, y, m, d, name);
      try { out.push({ path, session: name.replace(/\.jsonl$/, "").replace(/^rollout-/, ""), mtimeMs: statSync(path).mtimeMs }); } catch { /* removed */ }
    }
    if (out.length >= limit) return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// ── jcode ───────────────────────────────────────────────────────────────────

/** jcode's data folder: `$JCODE_HOME` or `~/.jcode`. */
export function jcodeHome(): string {
  return process.env.JCODE_HOME || join(homedir(), ".jcode");
}

/**
 * The startup of a jcode session record when it carries the request (a
 * `system_prompt` string). A record without it is not a measure: null.
 */
export function measureJcodeRecord(record: unknown, session = ""): Startup | null {
  const r = asObject(record);
  const system = asString(r?.system_prompt) || asString(asObject(r?.request)?.system);
  if (!r || !system) return null;
  const prompt = asString(asObject(asArray(r.messages)[0])?.content);
  return buildStartup(
    { harness: "jcode", session: session || asString(r.id), at: asString(r.created_at) || null, cwd: asString(r.working_dir) || null, version: null, model: asString(r.model) || null },
    [
      { id: "harness", group: "harness", kind: "harness", label: "harness", chars: system.length, ratio: "prose" },
      { id: "prompt", group: "prompt", kind: "prompt", label: "prompt", chars: prompt.length, ratio: "prose" },
    ],
    null,
    [],
  );
}

/** The newest jcode session record that carries a request, or null (nothing recorded, or no request in it). */
export function latestJcode(home: string): { startup: Startup | null; sessions: number } {
  const dir = join(home, "sessions");
  if (!existsSync(dir)) return { startup: null, sessions: 0 };
  const files = readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const f of files.slice(0, 20)) {
    try {
      const s = measureJcodeRecord(JSON.parse(readFileSync(join(dir, f.n), "utf8")), f.n.replace(/\.json$/, ""));
      if (s) return { startup: s, sessions: files.length };
    } catch { /* unreadable record */ }
  }
  return { startup: null, sessions: files.length };
}
