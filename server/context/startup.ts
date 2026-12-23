/**
 * What a Claude Code session reads before its first word, layer by layer
 * (CTX-START-01).
 *
 * The source is the session transcript `<config>/projects/<slug>/<session>.jsonl`:
 * before the first answer Claude Code (2.1.334 and later) records the request
 * it sent (`api-request-shape` for system blocks and tools, `api-request-blob`
 * for the messages, `api-request` for their order) and the attachments it
 * rendered into it (instruction files, listings, style, hook text). The first
 * `assistant` line carries the exact input token count.
 *
 * Each layer is estimated from its characters with a ratio per kind of text,
 * then every layer is rescaled by one factor so the layers add up to that exact
 * count. No proxy, no extra model call.
 */
import { createReadStream, readdirSync, statSync } from "fs";
import { readdir, stat } from "fs/promises";
import { basename, dirname, join } from "path";
import {
  STARTUP_GROUPS,
  type Startup,
  type StartupGroup,
  type StartupLayer,
  type StartupLayerKind,
} from "../../shared/harness-startup";

/** The first Claude Code version known to record the request in the transcript. */
export const RECORDED_SINCE = "2.1.334";

/**
 * Characters per token by kind of text, measured against the real count on
 * 2026-12-02. Only the proportions between layers depend on them: the rescale
 * makes the sum exact.
 */
export const CHARS_PER_TOKEN = {
  /** The user's instruction files and memory index (dense, mostly Italian markdown). */
  instructions: 2.15,
  deferred: 2.05,
  /** Skill and agent listings. */
  listing: 2.75,
  tools: 2.9,
  /** Harness prompt, MCP instructions, output style, and the user's first prompt. */
  prose: 3.1,
  hooks: 2.6,
} as const;
type RatioKind = keyof typeof CHARS_PER_TOKEN;

type Json = Record<string, unknown>;

const asObject = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asString = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => asArray(v).filter((x): x is string => typeof x === "string");

/** The line types the measure needs; every other line is skipped while reading. */
const KEPT_TYPES = new Set(["api-request-shape", "api-request-blob", "api-request", "attachment", "assistant"]);

function parseLine(bytes: Buffer): Json | null {
  if (!bytes.length) return null;
  try {
    return asObject(JSON.parse(bytes.toString("utf8")));
  } catch {
    return null;
  }
}

/**
 * Streams the transcript and stops at the first `assistant` line: everything
 * the measure needs comes before it, while the file can grow to gigabytes.
 * `bytesRead` is how much of the file was actually read.
 */
export async function readStartupLines(path: string): Promise<{ lines: Json[]; bytesRead: number }> {
  const lines: Json[] = [];
  let bytesRead = 0;
  let carry: Buffer = Buffer.alloc(0);
  const stream = createReadStream(path, { highWaterMark: 256 * 1024 });
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      bytesRead += chunk.length;
      const block: Buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      let nl: number;
      while ((nl = block.indexOf(10, start)) !== -1) {
        const line = parseLine(block.subarray(start, nl));
        start = nl + 1;
        if (!line || !KEPT_TYPES.has(asString(line.type))) continue;
        lines.push(line);
        if (line.type === "assistant") return { lines, bytesRead };
      }
      carry = block.subarray(start);
    }
    const last = parseLine(carry);
    if (last && KEPT_TYPES.has(asString(last.type))) lines.push(last);
    return { lines, bytesRead };
  } finally {
    stream.destroy();
  }
}

/** `mcp__<server>__<tool>` → `<server>`; a tool without the prefix is built in. */
export function mcpServerOf(toolName: string): string | null {
  const m = /^mcp__(.+?)__/.exec(toolName);
  return m ? m[1]! : null;
}

const SHELL_WRAPPERS = new Set(["env", "exec", "nohup", "command", "time", "sudo"]);
const INTERPRETERS = /^(python[\d.]*|node|bun|deno|ruby|perl|bash|sh|zsh|fish|npx|bunx|uv|uvx|tsx|ts-node)$/;
/**
 * A flag whose argument is inline code (`bash -lc`, `node -e`, `perl -ne`,
 * `python3 -c`), not a program. A short cluster with any of these letters
 * counts: a vaguer label (`bash -e x.sh` → bash) is better than code shown as one.
 */
const INLINE_CODE_FLAG = /^(-[A-Za-z]*[ceEp][A-Za-z]*|--eval|--print|--command)$/;
/** What an executable's file name looks like; anything else is a piece of code or an argument. */
const PROGRAM_NAME = /^[\w@+-][\w.@+-]{0,63}$/;

/**
 * The name a hook is shown with: the first executable its command runs
 * (basename), never the whole command, which can carry paths and secrets.
 * A shell guard (`[ -n "$X" ] || tool ...`) and an interpreter
 * (`python3 hook.py`) are looked through to the program that does the work;
 * an interpreter that runs inline code (`node -e "..."`) is the label itself.
 */
export function hookLabel(command: string): string {
  for (const segment of command.split(/&&|\|\||[;|]/)) {
    const words = (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
    if (!words.length || ["[", "[[", "test", "true", "false", ":"].includes(words[0]!)) continue;
    let interpreter = "";
    for (const word of words) {
      if (/^\w+=/.test(word) || SHELL_WRAPPERS.has(word)) continue;
      const name = basename(word);
      if (!interpreter && INTERPRETERS.test(name)) {
        interpreter = name;
        continue;
      }
      if (interpreter) {
        if (INLINE_CODE_FLAG.test(word) || word === "eval") return interpreter;
        if (word.startsWith("-") || word === "run") continue;
      }
      return PROGRAM_NAME.test(name) ? name : interpreter || "hook";
    }
    if (interpreter) return interpreter;
  }
  return "hook";
}

/**
 * The text a hook put into the context. A JSON answer contributes its
 * `additionalContext`; plain stdout counts only for `SessionStart`, the one
 * event whose stdout the harness adds as context.
 */
export function hookContextText(stdout: string, event: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{")) {
    try {
      const ctx = asObject(asObject(JSON.parse(trimmed))?.hookSpecificOutput)?.additionalContext;
      return typeof ctx === "string" ? ctx : "";
    } catch {
      // Not JSON after all: plain text that starts with a brace.
    }
  }
  return event === "SessionStart" ? trimmed : "";
}

/** A layer before tokens: its characters, the ratio for its kind and the texts to find in the messages. */
interface Piece {
  id: string;
  group: StartupGroup;
  kind: StartupLayerKind;
  label: string;
  ratio: RatioKind;
  chars: number;
  /** Texts this layer put into the messages, removed from them before the remainder is attributed. */
  texts: string[];
  path?: string;
  deny?: string;
  items?: { name: string; chars: number }[];
}

class Pieces {
  readonly byId = new Map<string, Piece>();
  add(p: Omit<Piece, "texts" | "chars"> & { text?: string; chars?: number; items?: { name: string; chars: number }[] }): void {
    const chars = p.chars ?? p.text?.length ?? 0;
    if (chars <= 0) return;
    const prev = this.byId.get(p.id);
    if (prev) {
      prev.chars += chars;
      if (p.text) prev.texts.push(p.text);
      if (p.items) prev.items = [...(prev.items ?? []), ...p.items];
      return;
    }
    const { text, ...rest } = p;
    this.byId.set(p.id, { ...rest, chars, texts: text ? [text] : [] });
  }
}

/** `<parent>/<file>`: enough to tell CLAUDE.md files apart, short enough for a row. */
const fileLabel = (path: string): string => `${basename(dirname(path))}/${basename(path)}`;

const OPAQUE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A name a person can read for a server registered under an opaque id: the words
 * its instructions open with, up to the first colon or full stop ("Claude Docs:
 * living docs..." reads "Claude Docs"). A readable server name stays as it is.
 */
export function readableServerName(server: string, block: string): string | null {
  if (!OPAQUE_ID.test(server)) return null;
  const first = block.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  const name = first?.split(/[:.]/)[0]?.replace(/[*_`]/g, "").trim();
  return name && name.length >= 2 && name.length <= 40 ? name : null;
}

function toolPieces(pieces: Pieces, tools: unknown[]): void {
  for (const raw of tools) {
    const tool = asObject(raw);
    const name = asString(tool?.name);
    // The placeholder and deferred tools send no schema: they are listed by name elsewhere.
    if (!tool || !name || name === "DeferredToolPlaceholder" || tool.defer_loading === true) continue;
    const chars = JSON.stringify({ name, description: tool.description ?? "", input_schema: tool.input_schema ?? {} }).length;
    const server = mcpServerOf(name);
    if (server) {
      pieces.add({ id: `tools:${server}`, group: "tools", kind: "tool-server", label: server, ratio: "tools", chars, deny: `mcp__${server}`, items: [{ name, chars }] });
    } else {
      pieces.add({ id: "tools:builtin", group: "tools", kind: "builtin-tools", label: "builtin", ratio: "tools", chars, items: [{ name, chars }] });
    }
  }
}

/**
 * One item per `- name: description` line of the skill listing. A plugin skill
 * has a colon in its name (`plugin:skill: ...`) and an aliased one a
 * parenthesis (`name (alias): ...`), so the name ends at the first `: ` or ` (`.
 */
function skillItems(content: string): { name: string; chars: number }[] {
  const items: { name: string; chars: number }[] = [];
  for (const line of content.split("\n")) {
    const m = /^- (\S+?)(?::\s|:$| \()/.exec(line);
    if (m) items.push({ name: m[1]!, chars: line.length + 1 });
  }
  return items;
}

function attachmentPieces(pieces: Pieces, attachments: Json[], serverNames: Record<string, string>): void {
  const hookTexts: { label: string; text: string }[] = [];
  for (const a of attachments) {
    if (a.type !== "hook_success") continue;
    const text = hookContextText(asString(a.stdout), asString(a.hookEvent));
    if (text) hookTexts.push({ label: hookLabel(asString(a.command)), text });
  }
  const countedHookTexts = new Set<string>();

  for (const a of attachments) {
    switch (a.type) {
      case "instructions":
        for (const raw of asArray(a.files)) {
          const file = asObject(raw);
          const path = asString(file?.path);
          const text = asString(file?.content);
          if (file?.type === "AutoMem") {
            pieces.add({ id: `memory:${path}`, group: "memory", kind: "memory-index", label: fileLabel(path), ratio: "instructions", text, path });
          } else {
            pieces.add({ id: `instructions:${path}`, group: "instructions", kind: "instruction-file", label: fileLabel(path), ratio: "instructions", text, path });
          }
        }
        break;
      case "skill_listing": {
        const text = asString(a.content);
        pieces.add({ id: "listings:skills", group: "listings", kind: "skills", label: "skills", ratio: "listing", text, items: skillItems(text) });
        break;
      }
      case "deferred_tools_delta": {
        // `addedLines` is what is rendered (a few names carry a short note); `addedNames` when it is absent.
        const lines = strings(a.addedLines);
        const text = (lines.length ? lines : strings(a.addedNames)).join("\n");
        pieces.add({ id: "listings:deferred", group: "listings", kind: "deferred-tools", label: "deferred", ratio: "deferred", text });
        break;
      }
      case "agent_listing_delta":
        pieces.add({ id: "listings:agents", group: "listings", kind: "agents", label: "agents", ratio: "listing", text: strings(a.addedLines).join("\n") });
        break;
      case "mcp_instructions_delta": {
        const names = strings(a.addedNames);
        strings(a.addedBlocks).forEach((text, i) => {
          const server = names[i] ?? `server-${i + 1}`;
          pieces.add({ id: `listings:mcp:${server}`, group: "listings", kind: "mcp-instructions", label: server, ratio: "prose", text });
          const readable = readableServerName(server, text);
          if (readable) serverNames[server] = readable;
        });
        break;
      }
      case "output_style_instructions": {
        const style = asObject(a.style);
        const name = asString(style?.name) || "style";
        pieces.add({ id: `style:${name}`, group: "style", kind: "style", label: name, ratio: "prose", text: asString(style?.prompt) });
        break;
      }
      case "hook_success": {
        if (a.hookEvent !== "SessionStart") break;
        const text = hookContextText(asString(a.stdout), "SessionStart");
        if (!text) break;
        const label = hookLabel(asString(a.command));
        countedHookTexts.add(text.trim());
        pieces.add({ id: `hooks:${label}`, group: "hooks", kind: "hook", label, ratio: "hooks", text });
        break;
      }
      default:
        break;
    }
  }

  // Context a hook added that no `hook_success` above already counted (another
  // event, or a hook whose record is missing): named by its command when one
  // matches, by the hook's name otherwise.
  for (const a of attachments) {
    if (a.type !== "hook_additional_context") continue;
    for (const text of strings(a.content)) {
      if (!text.trim() || countedHookTexts.has(text.trim())) continue;
      countedHookTexts.add(text.trim());
      const label = hookTexts.find((h) => h.text.trim() === text.trim())?.label ?? (asString(a.hookName) || "hook");
      pieces.add({ id: `hooks:${label}`, group: "hooks", kind: "hook", label, ratio: "hooks", text });
    }
  }
}

/** The text of one content block as the model reads it; images and documents count no characters. */
function blockText(block: unknown): string {
  if (typeof block === "string") return block;
  const b = asObject(block);
  if (!b) return "";
  if (b.type === "text") return asString(b.text);
  if (b.type === "tool_use") return JSON.stringify(b.input ?? {});
  if (b.type === "tool_result") {
    return typeof b.content === "string" ? b.content : asArray(b.content).map(blockText).join("\n");
  }
  return "";
}

/** Shorter texts are not removed from the messages: a few characters can match inside a tag and break it. */
const MIN_REMOVED_CHARS = 16;
const REMINDER = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/**
 * What the messages carry beyond the attributed layers: the `<system-reminder>`
 * blocks and every non-conversation message go to the harness, what is left of
 * the user's (and any carried-over) messages is the prompt.
 */
function messageRemainder(messages: Json[], attributed: string[]): { harness: number; prompt: number } {
  const blocks = messages.map((m) => ({
    conversation: m.role === "user" || m.role === "assistant",
    texts: (typeof m.content === "string" ? [m.content] : asArray(m.content).map(blockText)),
  }));
  const removable = attributed.filter((t) => t.length >= MIN_REMOVED_CHARS).sort((a, b) => b.length - a.length);
  for (const text of removable) {
    found: for (const msg of blocks) {
      for (let i = 0; i < msg.texts.length; i++) {
        const at = msg.texts[i]!.indexOf(text);
        if (at === -1) continue;
        msg.texts[i] = msg.texts[i]!.slice(0, at) + msg.texts[i]!.slice(at + text.length);
        break found;
      }
    }
  }
  let harness = 0;
  let prompt = 0;
  for (const msg of blocks) {
    for (const text of msg.texts) {
      if (!msg.conversation) {
        harness += text.length;
        continue;
      }
      const inReminders = (text.match(REMINDER) ?? ([] as string[])).reduce((sum, r) => sum + r.length, 0);
      harness += inReminders;
      prompt += text.length - inReminders;
    }
  }
  return { harness, prompt };
}

/**
 * Scales the estimates by one factor so they add up to `total` exactly:
 * each is rounded, and what rounding leaves over goes to the biggest one.
 */
export function scaleToTotal(estimates: number[], total: number): number[] {
  const sum = estimates.reduce((a, b) => a + b, 0);
  if (!estimates.length || sum <= 0) return estimates.map(() => 0);
  const out = estimates.map((e) => Math.round((e * total) / sum));
  let biggest = 0;
  for (let i = 1; i < out.length; i++) if (out[i]! > out[biggest]!) biggest = i;
  out[biggest]! += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/** Exact input of the first answer: fresh + cache-creation + cache-read tokens; null when not recorded. */
export function answerTotal(answer: Json | null): number | null {
  const usage = asObject(asObject(answer?.message)?.usage);
  if (!usage) return null;
  const n = (k: string) => (typeof usage[k] === "number" ? (usage[k] as number) : 0);
  const total = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
  return total > 0 ? total : null;
}

/**
 * The startup of one session from its transcript lines up to the first
 * answer. Null when no request was recorded (a harness older than
 * `RECORDED_SINCE`, or a session that never sent one).
 */
export function measureStartup(lines: Json[], session = ""): Startup | null {
  const answer = lines.find((l) => l.type === "assistant") ?? null;
  const requests = lines.filter((l) => l.type === "api-request");
  const request = requests.find((r) => r.id && r.id === answer?.requestRef) ?? requests[0] ?? null;
  const shapes = lines.filter((l) => l.type === "api-request-shape");
  const shapeLine = shapes.find((s) => s.shapeHash && s.shapeHash === request?.shapeHash) ?? shapes[0];
  if (!shapeLine) return null;
  const shape = asObject(shapeLine.shape) ?? {};

  const blobs = new Map<string, Json>();
  for (const b of lines) {
    const message = asObject(b.message);
    if (b.type === "api-request-blob" && message) blobs.set(asString(b.hash), message);
  }
  const tail = strings(request?.tail);
  const messages = tail.length ? tail.map((h) => blobs.get(h)).filter((m): m is Json => !!m) : [...blobs.values()];
  const attachments = lines.filter((l) => l.type === "attachment").map((l) => asObject(l.attachment)).filter((a): a is Json => !!a);

  const pieces = new Pieces();
  toolPieces(pieces, asArray(shape.tools));
  const serverNames: Record<string, string> = {};
  attachmentPieces(pieces, attachments, serverNames);

  let systemChars = asArray(shape.system).reduce<number>((sum, b) => sum + asString(asObject(b)?.text).length, 0);
  if (!systemChars) {
    // An empty shape: the prompt sections recorded by `prompt_snapshot` are the next best count.
    const snapshot = attachments.find((a) => a.type === "prompt_snapshot");
    systemChars = strings(snapshot?.systemPrompt).filter((s) => !/^__\w+__$/.test(s)).reduce((sum, s) => sum + s.length, 0);
  }
  const attributed = [...pieces.byId.values()].flatMap((p) => p.texts);
  const rest = messageRemainder(messages, attributed);
  pieces.add({ id: "harness", group: "harness", kind: "harness", label: "harness", ratio: "prose", chars: systemChars + rest.harness });
  pieces.add({ id: "prompt", group: "prompt", kind: "prompt", label: "prompt", ratio: "prose", chars: rest.prompt });

  const all = [...pieces.byId.values()];
  const estimates = all.map((p) => p.chars / CHARS_PER_TOKEN[p.ratio]);
  const exact = answerTotal(answer);
  const tokens = exact === null ? estimates.map((e) => Math.round(e)) : scaleToTotal(estimates, exact);

  const layers: StartupLayer[] = all.map((p, i) => {
    const named = p.kind === "tool-server" || p.kind === "mcp-instructions" ? serverNames[p.label] : undefined;
    const layer: StartupLayer = { id: p.id, group: p.group, kind: p.kind, label: named ?? p.label, chars: p.chars, tokens: tokens[i]! };
    if (p.path) layer.path = p.path;
    if (p.deny) layer.deny = p.deny;
    if (p.items?.length) {
      layer.items = p.items
        .map((it) => ({ name: it.name, tokens: Math.round((layer.tokens * it.chars) / p.chars) }))
        .sort((a, b) => b.tokens - a.tokens);
    }
    return layer;
  });
  layers.sort((a, b) => STARTUP_GROUPS.indexOf(a.group) - STARTUP_GROUPS.indexOf(b.group) || b.tokens - a.tokens);

  const firstWith = (key: string): string | null => {
    const hit = lines.find((l) => typeof l[key] === "string" && l[key]);
    return hit ? (hit[key] as string) : null;
  };
  return {
    harness: "claude-code",
    session: session || asString(shapeLine.sessionId) || firstWith("sessionId") || "",
    at: asString(request?.timestamp) || asString(shapeLine.timestamp) || null,
    cwd: firstWith("cwd"),
    version: asString(request?.version) || asString(shapeLine.version) || null,
    model: asString(asObject(request?.params)?.model) || null,
    total: exact ?? tokens.reduce((a, b) => a + b, 0),
    estimated: exact === null,
    layers,
    ...(Object.keys(serverNames).length ? { serverNames } : {}),
  };
}

/** Reads and measures one transcript. */
export async function measureTranscript(path: string): Promise<Startup | null> {
  const { lines } = await readStartupLines(path);
  return measureStartup(lines, basename(path, ".jsonl"));
}

export interface TranscriptFile {
  path: string;
  session: string;
  mtimeMs: number;
  size: number;
}

/** Every session transcript under the projects folder, newest first. */
export function listTranscripts(projectsHome: string): TranscriptFile[] {
  const out: TranscriptFile[] = [];
  let dirs: string[];
  try {
    dirs = readdirSync(projectsHome);
  } catch {
    return out;
  }
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(join(projectsHome, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(projectsHome, dir, name);
      try {
        const st = statSync(path);
        if (st.isFile()) out.push({ path, session: name.slice(0, -".jsonl".length), mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Removed while listing.
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Stats per batch in `listTranscriptsAsync`; between batches the loop gets its turn back. */
const LIST_BATCH = 64;

/**
 * The same listing as `listTranscripts`, for a loop that must not stall: the
 * directory reads and stats go through the thread pool, and the loop is handed
 * back between batches. On a loaded machine with thousands of transcripts the
 * synchronous version held the loop for tens of seconds.
 */
export async function listTranscriptsAsync(projectsHome: string): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  let dirs: string[];
  try {
    dirs = await readdir(projectsHome);
  } catch {
    return out;
  }
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await readdir(join(projectsHome, dir));
    } catch {
      continue;
    }
    const jsonl = names.filter((name) => name.endsWith(".jsonl"));
    for (let i = 0; i < jsonl.length; i += LIST_BATCH) {
      await Promise.all(
        jsonl.slice(i, i + LIST_BATCH).map(async (name) => {
          const path = join(projectsHome, dir, name);
          try {
            const st = await stat(path);
            if (st.isFile()) out.push({ path, session: name.slice(0, -".jsonl".length), mtimeMs: st.mtimeMs, size: st.size });
          } catch {
            // Removed while listing.
          }
        }),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
