/**
 * The trades an agent must know how to practise on a machine.
 *
 * WHY THEY WERE MISSING. Topics has 39 MCP tools of its own (tasks, browser,
 * agents), but none for WORKING: read a file, write it, search, run a command.
 * They were not needed, because the CLI did those things — `claude` arrives with
 * its own tools built in, and we watched the results go by. Take the CLI away
 * and this is the hole left behind, and the real cost of the native runtime.
 *
 * THE SHAPE IS ANTHROPIC'S. Every tool has a name, a description and a JSON
 * schema: that is what ends up in `tools` on the request, and the model chooses
 * on the DESCRIPTION. They are written for the model, not for us: a vague
 * description is a tool used badly.
 *
 * THE PERIMETER IS THE WORKSPACE, and it is the constraint that makes this file
 * something other than a wrapper over `fs`. An agent that gets a path wrong must
 * not be able to read `~/.ssh` or write outside the project: every path is
 * resolved and checked against the session root BEFORE touching the disk. It is
 * not a sandbox — a shell command can always step out — but it is the difference
 * between a mistake and an incident.
 */

import { freezeWhy } from "../../../shared/freeze-cause";
import { BASH_DESCRIPTION, BASH_TIMEOUT_HINT, BASH_TIMEOUT_PROPERTY, DEFAULT_BASH_TIMEOUT_MS, resolveBashTimeoutMs } from "./bash-timeout";
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from "fs";
import { resolve, relative, isAbsolute, dirname } from "path";
import { spawn } from "child_process";
import { killProcessTree } from "../../lib/process-tree";
import { registerNativeCommand } from "../../lib/native-command-registry";
import { lowPriorityArgv } from "../../lib/low-priority";
import { agentBaseEnv } from "../../lib/agent-env";
import { guardedCommand } from "./signal-guard";
import { readSlashCommandSource } from "../../lib/slash-command-source";
import { htmlToMarkdown } from "../../lib/html-to-markdown";
import { protectedDirExcludes } from "../../lib/protected-app-data";
import { isTopicsSecretPath } from "../../lib/topics-secret-path";
import { globAnswer, globFiles } from "./glob-files";
import { reachesTopicsFolder, resolveSearchRoot } from "./search-root";
import { imageShape } from "../../services/image-shape";
import { imageCaption, type ToolImage } from "./image-normalize";
import { MAX_IMAGE_VIEWS, imageContentId, imageRefusal, imageViewNote } from "./image-views";
import { tmpdir } from "os";
import { insideAnyRoot, loadWriteRoots } from "./write-roots";
import { heldLine, receivedLine, withHeldLine } from "../../../shared/held-command";
import { runningNote } from "./running-note";

import { expandHome } from "../../lib/expand-home";
import { isHeavyCommand, heavyLabel } from "../../lib/heavy-command";
import { acquireHeavySlotForCommand } from "../../services/heavy-slot-default";
import { headUnits, tailUnits } from "../../lib/code-points";
import { KEEP_ENV, chatEnv, leftBehind, newMark, ownedProcesses, recordProcesses } from "../../lib/chat-processes";

export interface ToolSpec {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /**
   * The API holds each argument back until its value is complete, unless the
   * tool asks for it as it is written. Set on the tools whose one long argument
   * the row shows growing: a command (CHAT-TOOL-17), a file (CHAT-TOOL-19).
   */
  eager_input_streaming?: boolean;
}

export interface ToolContext {
  /** La radice entro cui questo agente può operare. */
  workspace: string;
  /** Timeout dei comandi shell, in millisecondi. */
  bashTimeoutMs?: number;
  /**
   * LA FINE DEL TURNO DEVE ARRIVARE FIN QUI DENTRO.
   *
   * Il ciclo dell'agente guarda `signal.aborted` in cima a ogni giro, ma un
   * turno passa la maggior parte del tempo FERMO dentro un tool: da lì il
   * controllo in cima non si raggiunge più. Il 20/08 su topic:9f9e9629 lo
   * spegnimento del server ha annullato un turno bloccato in un `bash` con un
   * `sleep 100`; nessuno ascoltava, il processo è uscito prima, e la chat è
   * rimasta con una risposta troncata a metà frase e nessuna spiegazione — il
   * cartello che l'avrebbe scritta si accende dopo `onAborted`, che su quel
   * cammino non è mai arrivato.
   *
   * Chi esegue un comando lungo lo passa a `runCommand`, che ci attacca
   * l'uccisione dell'albero. Assente = comportamento di prima, invariato.
   */
  signal?: AbortSignal;
  /**
   * The session this turn belongs to. The swap freezer needs it to know WHOSE
   * command a child of the server is: a native `bash` runs in the server's own
   * process group, so without an owner it is indistinguishable from Topics' own
   * work (`server/lib/agent-tool-children.ts`).
   */
  sessionKey?: string;
  /** How many times this chat has already been shown the image with this content id (`image-views.ts`). */
  imageViews?: (id: string) => number;
  /**
   * THE OUTPUT OF A COMMAND STILL RUNNING, for whoever is watching the row.
   *
   * A `bash` at p90 lasts 65-115 s, and without this the chat showed a spinner
   * and the command for all of it: nothing said whether it was working, stuck
   * on a prompt or failing at test 3 of 400. `bash` passes it on, and `web_fetch`
   * says how much of the page has arrived (CHAT-TOOL-20). Every
   * call carries the WHOLE current tail (the last 16 KB, starting at a line
   * start unless one line fills them all), never the new piece: the client
   * replaces the row's `result`, so applying every call or only the last
   * leaves the same state. At most one call every 250 ms, none after the
   * answer, and a callback that throws is ignored: this is a courtesy to the
   * viewer and cannot break the agent's command. Absent = the behaviour of
   * before, unchanged.
   */
  onOutput?: (tail: string) => void;
}

export interface ToolResult {
  content: string;
  /**
   * Images a tool call surfaced, as an `image` content block will want them:
   * base64 bytes plus the media type the API needs to decode them. Absent for
   * every ordinary text result, which is the vast majority — this field exists
   * so `agent-loop.ts` can tell the two apart without inspecting `content`.
   */
  images?: ToolImage[];
  isError?: boolean;
  /**
   * Tools this result loads, sent as `tool_reference` blocks instead of the
   * text (`tool_search`, see `tool-deferral.ts`). `content` is still what the
   * chat shows and what the DB keeps.
   */
  references?: string[];
}

/**
 * How much of a file one call reads, without `limit`. It was 400k: two such
 * reads in the same round were enough on their own to blow a 200k window,
 * and the 400 they produced stayed in the session for good. Now it is of the
 * order of the CLI's 2000 lines: past that, the tool says to page.
 */
const MAX_READ_BYTES = 120_000;
/** Quanto output di un comando si rimanda al modello. */
const MAX_OUTPUT_CHARS = 30_000;
/**
 * A command's output goes to the model as its HEAD plus its TAIL, never the head
 * alone: the end of a build or a test run is where the verdict is, and a result
 * this size that is too big is what gets pruned later as "result removed to make
 * room". 14k characters in total, instead of the 30k the head-only cut allowed.
 */
export const COMMAND_HEAD_CHARS = 4_000;
export const COMMAND_TAIL_CHARS = 10_000;

/** Keeps the first and the last part of a stream, counting what fell out between them. */
export function createHeadTail(headChars = COMMAND_HEAD_CHARS, tailChars = COMMAND_TAIL_CHARS) {
  let head = "";
  let tail = "";
  let dropped = 0;
  return {
    append(s: string): void {
      if (head.length < headChars) {
        const room = headChars - head.length;
        const part = headUnits(s, room);
        head += part;
        s = s.slice(part.length);
      }
      tail += s;
      if (tail.length > tailChars * 2) {
        dropped += tail.length - tailChars;
        tail = tailUnits(tail, tailChars);
      }
    },
    text(): string {
      let t = tail;
      let gone = dropped;
      if (t.length > tailChars) { gone += t.length - tailChars; t = tailUnits(t, tailChars); }
      return gone > 0 ? `${head}\n\n[...troncato: ${gone} caratteri nel mezzo, restano l'inizio e la fine]\n\n${t}` : head + t; // allow-italian: text the model reads
    },
  };
}
/**
 * How much of a running command's output the live tail keeps: the LAST part,
 * unlike `out`. Bytes, not characters: a check mark or a progress block is
 * three bytes, and a cap in characters let a frame grow to three times this.
 */
const LIVE_TAIL_BYTES = 16 * 1024;
/** The live tail goes out at most this often: 4 frames/s to every window watching the topic. */
const LIVE_TAIL_EVERY_MS = 250;
/** How long the last output still in the pipe gets, after the leader has exited. */
const DRAIN_AFTER_EXIT_MS = 250;
/** How long a kill gets before the answer goes out anyway, event or no event. */
const GRACE_AFTER_KILL_MS = 2_000;
/** How long a URL gets to answer. A page that needs longer is not documentation. */
const WEB_FETCH_TIMEOUT_MS = 30_000;
/** Cosa legge l'agente — e l'utente — quando il turno muore sotto un comando. */
const MOTIVO_ANNULLATO = "[comando interrotto: il turno è stato annullato mentre girava]";

/**
 * Risolve un percorso DENTRO la workspace, o spiega perché no.
 *
 * Il controllo è su `relative()` e non su `startsWith()`: `/tmp/progetto-altro`
 * comincia per `/tmp/progetto` ma non ci sta dentro, e un confronto di stringhe
 * lo lascerebbe passare. `relative()` risponde con `..` quando si esce, che è
 * la domanda vera.
 */
function safePath(ctx: ToolContext, p: string): string {
  const abs = isAbsolute(p) ? resolve(p) : resolve(ctx.workspace, p);
  const rel = relative(resolve(ctx.workspace), abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`percorso fuori dalla workspace: ${p}`);
  }
  if (isTopicsSecretPath(abs)) refuseTopicsSecret(p);
  return abs;
}

/** The folder Topics keeps for itself is in nobody's workspace, also when that is a folder above it. */
function refuseTopicsSecret(asked: string): never {
  throw new Error(`a protected folder of Topics, not opened: ${asked}`);
}

/** For a file about to be opened, links followed. */
function requireNotTopicsSecret(path: string, asked: string): void {
  if (isTopicsSecretPath(path) || reachesTopicsFolder(path)) refuseTopicsSecret(asked);
}

/**
 * Like `safePath`, for WRITING: the workspace plus the roots declared for it in
 * `native-write-roots.json` (see `write-roots.ts`). Everything else stays closed.
 */
function safeWritePath(ctx: ToolContext, raw: string): string {
  const expanded = expandHome(raw);
  requireNotTopicsSecret(resolve(ctx.workspace, expanded), raw);
  try {
    return safePath(ctx, expanded);
  } catch (err) {
    const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(ctx.workspace, expanded);
    // The OS scratch dir is always writable: it is disposable by definition.
    const scratch = [...new Set([tmpdir(), "/tmp"].map((d) => resolve(d)))];
    if (insideAnyRoot(abs, [...scratch, ...loadWriteRoots(resolve(ctx.workspace))])) return abs;
    throw err;
  }
}

/** Only for a MISSING path outside the workspace, where there are no bytes to read. */
const RASTER_IMAGE_NAME = /\.(png|jpe?g|gif|webp)$/i;

/**
 * Like `safePath`, but for reading ONLY: a raster image can live outside the
 * workspace, no other file can.
 *
 * WHY. `read_file` is the only way for an agent to LOOK AT a picture it did
 * not itself write (a screenshot in `~/Desktop`, an export in a sibling
 * folder), and the perimeter cannot tell "look at" from "touch" apart.
 * Measured: the native Darkroom topic could not read its own working photos.
 *
 * ONLY A RASTER (png, jpeg, gif, webp: `format` in `image-shape.ts`), decided
 * on the BYTES. An SVG is text, like anything that merely contains an `<svg>`
 * tag: letting the vector shape through handed back a source file of another
 * repository as numbered text. `read_file` answers an outside path only as an
 * image. A missing outside path named like an image passes, so `read_file`
 * answers "not found" instead of sending the agent around a wall that is not there.
 */
function resolveReadPath(ctx: ToolContext, raw: string): { path: string; outside: boolean } {
  const expanded = expandHome(raw);
  try {
    return { path: safePath(ctx, expanded), outside: false };
  } catch (err) {
    const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(ctx.workspace, expanded);
    if (!existsSync(abs)) {
      if (RASTER_IMAGE_NAME.test(abs)) return { path: abs, outside: true };
      throw err;
    }
    if (statSync(abs).isFile() && imageShape(abs)?.format) return { path: abs, outside: true };
    throw err;
  }
}

function truncate(s: string, max = MAX_OUTPUT_CHARS): string {
  if (s.length <= max) return s;
  const cut = s.length - max;
  return `${headUnits(s, max)}\n\n[...troncato: altri ${cut} caratteri]`;
}

export const CODING_TOOLS: ToolSpec[] = [
  {
    name: "read_file",
    description:
      "Read a file from the workspace. Returns the content with 1-based line numbers, which is what you need to then edit it precisely. Use `offset`/`limit` for large files. Prefer this over `bash cat`: the line numbers make edits reliable. Also reads IMAGES (PNG, JPEG, GIF, WebP): use it on any image path (including a path outside the workspace, and `~/`) and you will see the actual picture, not garbled text. Outside the workspace only those images can be read.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path, absolute or relative to the workspace root." },
        offset: { type: "number", description: "First line to read (1-based). Omit to start from the top." },
        limit: { type: "number", description: "How many lines to read. Omit for the whole file." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Write a file, creating parent directories as needed. OVERWRITES the whole file: to change part of an existing file use `edit_file` instead, which cannot silently discard content you did not read.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path, absolute or relative to the workspace root." },
        content: { type: "string", description: "The full new content of the file." },
      },
      required: ["path", "content"],
    },
    eager_input_streaming: true,
  },
  {
    name: "edit_file",
    description:
      "Replace an exact string in a file. `old` must appear EXACTLY ONCE. If it appears zero times or many, the edit fails and nothing is written, so include enough surrounding context to make it unique. This is the safe way to change part of a file you have read.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path, absolute or relative to the workspace root." },
        old: { type: "string", description: "Exact text to find. Must be unique in the file." },
        new: { type: "string", description: "Text to put in its place." },
      },
      required: ["path", "old", "new"],
    },
    eager_input_streaming: true,
  },
  {
    name: "bash",
    description: BASH_DESCRIPTION,
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command line to run." },
        cwd: { type: "string", description: "Working directory, relative to the workspace. Defaults to the workspace root." },
        timeout: BASH_TIMEOUT_PROPERTY,
      },
      required: ["command"],
    },
    eager_input_streaming: true,
  },
  {
    name: "grep",
    description:
      "Search file CONTENTS for a regular expression, recursively. Returns matching lines with file and line number. This is how you find where something is defined or used, before reading whole files.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "Directory or file to search. Defaults to the workspace root." },
        glob: { type: "string", description: "Only search files matching this glob, e.g. '*.ts'." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "glob",
    description:
      "Find files by NAME pattern, e.g. '**/*.test.ts'. Use this when you know what a file is called; use `grep` when you know what is inside it.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, relative to the search root." },
        path: { type: "string", description: "Directory to search from. Defaults to the workspace root." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "todo_write",
    description:
      "Write or update the task list for the work you are doing right now. Use it for any job with three or more steps, or when the user gives you several things at once: send the whole list every time (it REPLACES the previous one), marking each item pending, in_progress or completed. Keep exactly one item in_progress, and mark it completed as soon as it is done rather than in a batch at the end. The list is shown to the user while you work, so it is also how they see what you understood and where you are.",
    input_schema: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: "The complete list, in order. It replaces the previous one.",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "The step, imperative and short: 'Add the endpoint'." },
              status: { type: "string", enum: ["pending", "in_progress", "completed"], description: "Where this step stands." },
              activeForm: { type: "string", description: "The same step in the present continuous, shown while it runs: 'Adding the endpoint'." },
            },
            required: ["content", "status"],
          },
        },
      },
      required: ["todos"],
    },
  },
  {
    name: "web_fetch",
    description:
      "Fetch a URL and read it as text: HTML comes back as markdown (headings, lists, links and code kept), JSON pretty-printed, plain text as it is. Use it for documentation, release notes, an API response, a raw file on the web. It does NOT run JavaScript, so a page that builds its content in the browser comes back nearly empty. Only http and https, and it never sends a body: this is reading, not calling.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL." },
        max_chars: { type: "number", description: "Cap on the text returned. Default 30000." },
      },
      required: ["url"],
    },
  },
  {
    name: "skill",
    description:
      "Load a skill: a procedure already written for a recurring task (deploys, reviews, repo-specific workflows). The available skills are listed in your system prompt with one-line descriptions. Call this BEFORE improvising when the task matches one of them. What comes back are instructions to follow in place of your default approach. If the user types /<name>, that is an explicit request to invoke it.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact skill name from the list in your system prompt, no leading slash." },
      },
      required: ["name"],
    },
  },
];

/**
 * The tools that do not need a project on disk.
 *
 * A conversation with no workspace is offered NO tool, and the reason is sound
 * for every tool that resolves a path: an agent handed `read_file` with no root
 * guesses where the project is, and guessing means touching files at random.
 * These two resolve nothing. The plan lives in the transcript and the fetch goes
 * to the network, so withholding them buys no safety and costs the obvious
 * thing: a plain chat asked to read a URL could not, and had to explain why to
 * someone who can see the browser pane two panes away.
 */
const WORKSPACE_FREE = new Set(["todo_write", "web_fetch"]);
export const WORKSPACE_FREE_TOOLS: ToolSpec[] = CODING_TOOLS.filter((t) => WORKSPACE_FREE.has(t.name));

/** Why `cwd` cannot be a working directory, or null when it can. */
export function missingCwd(cwd: string): string | null {
  try {
    if (statSync(cwd).isDirectory()) return null;
    return `working directory is not a directory: ${cwd}`;
  } catch {
    return `working directory does not exist: ${cwd} (the session's folder was removed or moved; nothing was run)`;
  }
}

/** A wait in the heavy line shorter than this is not shown. */
const QUEUE_SHOWN_AFTER_MS = 1_000;

/** Waits for a place in the heavy line and, past a second, says so on the row: it reads "running" already. */
async function sayingItIsQueued<T>(place: Promise<T>, onOutput?: (tail: string) => void): Promise<T> {
  if (!onOutput) return place;
  const say = (tail: string) => { try { onOutput(tail); } catch { /* the viewer's problem, never the command's */ } };
  const askedAt = Date.now();
  let said = false;
  const timer = setTimeout(() => { said = true; say(heldLine("queued", askedAt)); }, QUEUE_SHOWN_AFTER_MS);
  try { return await place; }
  finally {
    clearTimeout(timer);
    if (said) say("");
  }
}

async function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  owner?: { sessionKey?: string; command?: string; killNote?: string },
  onOutput?: (tail: string) => void,
): Promise<{ out: string; code: number | null; annullato?: boolean }> {
  // Già annullato: far partire il comando vorrebbe dire spendere secondi per
  // un risultato che nessuno leggerà, sul cammino di uno spegnimento che ha
  // fretta. Si risponde subito, e con la ragione.
  if (signal?.aborted) return { out: MOTIVO_ANNULLATO, code: null, annullato: true };
  // A MISSING CWD IS NAMED, NOT LEFT TO THE SPAWN. Bun reports it as
  // "ENOENT: no such file or directory, posix_spawn '<argv[0]>'": the binary
  // (`/usr/sbin/taskpolicy`, `/usr/bin/nice`), which exists, and not the
  // folder, which does not. On 18/12 that sent a coordinator chat looking at
  // the wrong end of the chain for hours.
  const missing = missingCwd(cwd);
  if (missing) return { out: missing, code: null };
  // A heavy command stands in the machine-wide line first (fail-open: any
  // trouble with the broker and it just starts), and frees its place when it ends.
  const heavyLease = owner?.command && isHeavyCommand(owner.command)
    ? await sayingItIsQueued(acquireHeavySlotForCommand({ label: heavyLabel(owner.command), signal }), onOutput)
    : null;
  // A chat's command is marked, so what it leaves running is recorded as the chat's.
  const chat = owner?.sessionKey && owner.command ? { key: owner.sessionKey, mark: newMark() } : null;
  const marks = chat ? chatEnv(chat.mark, await ownedProcesses(chat.key)) : null;
  if (signal?.aborted) { heavyLease?.release(); return { out: MOTIVO_ANNULLATO, code: null, annullato: true }; }
  return new Promise((res) => {
    // An agent's command runs at agent priority (nice 15, `utility` QoS, see
    // server/lib/low-priority.ts) and in the agent's environment (lib/agent-env.ts):
    // with no `env`, Bun hands it the server's launch environment, secrets included.
    const argv = lowPriorityArgv([cmd, ...args]);
    // TOPICS_SESSION_KEY: the chat that runs the command, so a tool it starts
    // (`delegate`, a script) can hand work back to THIS chat on the engine
    // (`/api/sessions/:key/agents/spawn`) instead of reaching for a CLI.
    let env = owner?.sessionKey ? { ...agentBaseEnv(), TOPICS_SESSION_KEY: owner.sessionKey } : agentBaseEnv();
    if (marks) env = { ...env, ...marks };
    // A chat's command leads its own group: what it leaves behind stays in it.
    const detached = !!chat && process.platform !== "win32";
    const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"], env, detached });
    if (heavyLease) {
      child.once("exit", () => heavyLease.release());
      child.once("error", () => heavyLease.release());
    }
    const collected = createHeadTail();
    let annullato = false;
    let closed = false;
    // THE LIVE TAIL HAS A BUFFER OF ITS OWN. `out` stops growing at twice the
    // cap, because the model gets its head and tail cut later on: a tail cut
    // from `out` would stand still halfway through a verbose command. This one
    // keeps the LAST 16 KB, dropping the head at a line start after every chunk,
    // so its memory cost is fixed whatever the command prints. It holds bytes
    // and is decoded only when it goes out, which also mends a character split
    // across two chunks.
    let tail = Buffer.alloc(0);
    let tailTimer: ReturnType<typeof setTimeout> | undefined;
    let tailSentAt = Date.now();
    /** The line the tail ends with while Topics holds the command stopped (CHAT-TOOL-16). */
    let held: string | undefined;
    const sendTail = () => {
      tailTimer = undefined;
      tailSentAt = Date.now();
      try { onOutput!(withHeldLine(tail.toString(), held)); } catch { /* the viewer's problem, never the command's */ }
    };
    const cap = (d: Buffer) => {
      // Si tronca MENTRE arriva, non alla fine: un comando che sputa un giga
      // non deve riempire la memoria del server prima di essere tagliato.
      collected.append(d.toString());
      // After the answer nothing goes out: a partial would only be old text on
      // a row that already shows the result. A child holding the pipe open can
      // still write here after that.
      if (!onOutput || closed) return;
      tail = Buffer.concat([tail, d]);
      if (tail.length > LIVE_TAIL_BYTES) {
        tail = tail.subarray(-LIVE_TAIL_BYTES);
        // The cut goes after the first newline, when a line follows it. One
        // line longer than the buffer (a `\r` progress bar, a JSON on one line)
        // has no start to cut at, even once its own newline closes it: cutting
        // there would send an EMPTY tail and the row would lose it. It is kept
        // from the first whole character, and the client shows its last redraw.
        const lineStart = tail.indexOf(0x0a);
        let from = lineStart >= 0 && lineStart < tail.length - 1 ? lineStart + 1 : 0;
        while (from < tail.length && (tail[from]! & 0xc0) === 0x80) from++;
        tail = tail.subarray(from);
      }
      if (!tailTimer) {
        tailTimer = setTimeout(sendTail, Math.max(0, tailSentAt + LIVE_TAIL_EVERY_MS - Date.now()));
        tailTimer.unref?.();
      }
    };
    const sayHeld = (line: string | undefined) => {
      held = line;
      if (!onOutput || closed) return;
      if (tailTimer) clearTimeout(tailTimer);
      sendTail();
    };
    child.stdout.on("data", cap);
    child.stderr.on("data", cap);
    const abbatti = () => {
      // TUTTO L'ALBERO, non il solo figlio. Il comando gira in una shell, e chi
      // lavora davvero (il compilatore, il server, il test runner) e' un suo
      // discendente: un segnale al solo wrapper lasciava vivo il lavoro che il
      // timeout doveva fermare, con la sua porta e la sua CPU.
      killProcessTree(child.pid ?? 0).catch(() => { /* nessuno da uccidere */ });
    };
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const chiudi = (r: { out: string; code: number | null }) => {
      if (closed) return;
      closed = true;
      forgetCommand?.();
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      // The result travels on `onToolResult`: a tail still queued would land after it.
      if (tailTimer) clearTimeout(tailTimer);
      signal?.removeEventListener("abort", suAbort);
      const answer = () => res({ ...r, ...(annullato ? { annullato: true } : {}) });
      if (!chat) return answer();
      // Recorded before the answer: the next command must already find them.
      void leftBehind(chat.mark, child.pid, !!owner?.command?.includes(`${KEEP_ENV}=1`))
        .then((left) => recordProcesses(chat.key, left))
        .catch((error) => console.error("[chat-processes] record failed", error))
        .finally(answer);
    };
    // The answer goes out after the grace EVEN IF no event arrives: killing is a
    // request, not a guarantee. The leader may already be gone (its children
    // reparented to init, out of reach of a tree computed from its pid) or may
    // ignore the signal. A timeout that does not answer is worse than the
    // command it was there to bound.
    const giveUp = () => {
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = setTimeout(() => chiudi({ out: collected.text(), code: null }), GRACE_AFTER_KILL_MS);
      drainTimer.unref?.();
    };
    // THE DEADLINE IS PAUSABLE, and it has to be. Under sustained swap Topics
    // can SIGSTOP this command's whole tree (`services/swap-freeze.ts`): a wall
    // clock ticking through the pause would kill, at 120 s, a command that spent
    // 60 of them stopped by us - a red invented by the brake that was meant to
    // protect the machine. `onFreeze` banks what is left, `onThaw` re-arms it
    // and writes the one line that tells the agent it happened, so a timeout
    // that expired INSIDE the frozen tree (a Playwright action, a fetch) is
    // readable as an artefact of the freeze and not as a defect of the code.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let leftMs = timeoutMs;
    let armedAt = Date.now();
    const arm = (ms: number): void => {
      leftMs = Math.max(0, ms);
      armedAt = Date.now();
      timer = setTimeout(() => {
        abbatti();
        collected.append(`\n[comando ucciso dopo ${timeoutMs}ms]${owner?.killNote ? `\n${owner.killNote}` : ""}`);
        giveUp();
      }, leftMs);
      timer.unref?.();
    };
    arm(timeoutMs);
    const forgetCommand = child.pid && owner?.sessionKey
      ? registerNativeCommand({
        sessionKey: owner.sessionKey,
        pid: child.pid,
        command: owner.command ?? `${cmd} ${args.join(" ")}`,
        startedAt: Date.now(),
        onFreeze: () => {
          sayHeld(heldLine("frozen", Date.now()));
          if (timer) clearTimeout(timer);
          timer = undefined;
          leftMs = Math.max(0, leftMs - (Date.now() - armedAt));
        },
        onThaw: (frozenMs, cause) => {
          collected.append(`\n[fermo ${Math.round(frozenMs / 1000)} s: Topics lo ha congelato ${freezeWhy(cause)}, poi e' ripreso]`);
          arm(leftMs);
          sayHeld(undefined);
        },
      })
      : null;
    // IL TURNO È FINITO MENTRE IL COMANDO GIRAVA. Non è il timeout del comando:
    // è lo spegnimento del server o uno stop dell'utente, e la differenza va
    // detta — `[exit null]` nudo manda a cercare un guasto che non c'è stato.
    function suAbort() {
      annullato = true;
      abbatti();
      collected.append(`\n${MOTIVO_ANNULLATO}`);
      giveUp();
    }
    signal?.addEventListener("abort", suAbort, { once: true });
    // IT WAITS FOR `exit`, NOT `close`. `close` arrives when the process has
    // exited AND every pipe we gave it is closed — and those pipes are inherited
    // by anything descending from it. `cd x && nohup <daemon> > log 2>&1 &`
    // redirects the daemon, but the subshell waiting on it keeps OUR stdout and
    // stderr open: `close` never comes. On 2026-09-02 two turns sat on
    // `bash:running` for hours that way, with the tool promise never resolved,
    // the agent loop stuck inside its await, and every watchdog above convinced
    // it was working.
    // `exit` looks at the leader alone. What is still in the pipe is collected in
    // a short drain window, then the answer goes out.
    child.on("exit", (code) => {
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = setTimeout(() => chiudi({ out: collected.text(), code }), DRAIN_AFTER_EXIT_MS);
      drainTimer.unref?.();
    });
    child.on("close", (code) => chiudi({ out: collected.text(), code }));
    child.on("error", (err) => chiudi({ out: String(err), code: null }));
  });
}

/**
 * A URL, downloaded and turned into something worth spending tokens on.
 *
 * THE BODY IS READ WITH A CAP WHILE IT ARRIVES, exactly like a shell command's
 * output and for the same reason: a URL is whatever the model typed, and a
 * mistyped one can be a release tarball or a database dump. Waiting for
 * `res.text()` on that means the server holds the whole thing in memory before
 * discovering it had to throw it away.
 *
 * THE CONTENT TYPE DECIDES, not the extension: a `.php` that answers JSON is
 * JSON, and a URL ending in `.md` that answers a login page is HTML. What is
 * not text at all comes back as a NAMED refusal ("image/png, 240 kB") rather
 * than as mojibake the model would try to read.
 */
async function fetchAsText(u: URL, cap: number, signal?: AbortSignal, onOutput?: (tail: string) => void): Promise<ToolResult> {
  // Already cancelled: opening the connection would spend seconds of a shutdown
  // that has none for an answer nobody will read. Same rule as `runCommand`, and
  // it has to be a CHECK, not a listener: `abort` has already fired.
  if (signal?.aborted) return { content: MOTIVO_ANNULLATO, isError: true };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), WEB_FETCH_TIMEOUT_MS);
  timer.unref?.();
  // The turn's end reaches in here too: a fetch on a host that never answers
  // would otherwise hold a shutdown for its full timeout.
  const forwardAbort = () => ac.abort();
  signal?.addEventListener("abort", forwardAbort, { once: true });
  const note = runningNote(onOutput);
  try {
    const res = await fetch(u.toString(), {
      redirect: "follow",
      signal: ac.signal,
      headers: {
        // A default-less fetch is refused by a fair number of sites, and the
        // honest answer to "who is asking" is a name, not a browser costume.
        "user-agent": "topics-agent/1.0 (+https://armonia.io)",
        accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
        "accept-language": "en,it;q=0.9",
      },
    });

    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    const body = res.body ? await readCapped(res.body, cap * 4, (bytes) => note.say(receivedLine(bytes))) : "";

    if (!res.ok) {
      // The status alone sends the model guessing. The first lines of the body
      // are usually the API's own explanation of what it disliked.
      const head = headUnits(plainish(type, body, u), 2_000);
      return { content: `[HTTP ${res.status} ${res.statusText}] ${u.toString()}\n${head}`, isError: true };
    }
    if (!isTextual(type)) {
      const size = res.headers.get("content-length");
      return {
        content: `not a text resource: ${type || "unknown content type"}${size ? `, ${size} bytes` : ""}. `
          + `Download it with bash if you need the file itself.`,
        isError: true,
      };
    }

    const finale = res.url && res.url !== u.toString() ? `\n(redirected to ${res.url})` : "";
    if (type.includes("json")) {
      let pretty = body;
      try { pretty = JSON.stringify(JSON.parse(body), null, 2); } catch { /* not valid JSON: it stays as it came */ }
      return { content: truncate(`# ${u.toString()}${finale}\n\n${pretty.trim()}`, cap) };
    }
    if (type.includes("html") || type.includes("xhtml")) {
      const page = htmlToMarkdown(body, res.url || u.toString());
      const head = `# ${page.title ?? u.hostname}\n${u.toString()}${finale}`;
      const text = page.markdown.trim();
      return {
        content: truncate(
          text
            ? `${head}\n\n${text}`
            // An empty extraction is a RESULT, and saying which one saves the
            // model a second identical fetch: the page paints itself in the
            // browser, and no regex will ever find text that is not in the HTML.
            : `${head}\n\n(no readable text in the HTML: the page probably builds its content with JavaScript, `
              + `which this tool does not run)`,
          cap,
        ),
      };
    }
    return { content: truncate(`# ${u.toString()}${finale}\n\n${body.trim()}`, cap) };
  } catch (err) {
    if (signal?.aborted) return { content: MOTIVO_ANNULLATO, isError: true };
    if (ac.signal.aborted) return { content: `${u.toString()} did not answer within ${WEB_FETCH_TIMEOUT_MS}ms`, isError: true };
    // DNS, TLS, connection refused: the message is the useful part.
    return { content: `could not fetch ${u.toString()}: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  } finally {
    note.stop();
    clearTimeout(timer);
    signal?.removeEventListener("abort", forwardAbort);
  }
}

/** Is this something a model can read, or a blob to be downloaded? */
function isTextual(contentType: string): boolean {
  if (!contentType) return true; // no header at all: try, the worst case is noise
  return /^text\//.test(contentType)
    || /(json|xml|javascript|ecmascript|x-yaml|yaml|csv|markdown|x-sh|urlencoded)/.test(contentType);
}

/** The body when it is only going into an error line: readable, not pretty. */
function plainish(type: string, body: string, u: URL): string {
  return type.includes("html") ? htmlToMarkdown(body, u.toString()).markdown : body.trim();
}

/** Read a stream up to `maxBytes` and stop pulling: the rest is never downloaded. */
async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number, onBytes: (bytes: number) => void): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      onBytes(bytes);
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => { /* the other end is already gone */ });
  }
  return out + decoder.decode();
}

/**
 * The `skill` tool's answer, shared by this loop and the server route the Rust
 * host calls (`POST /api/skills/load`, `routes/mcp.ts`), so the two read the
 * same folders through the same name gate and answer the same bytes. `cwd` is
 * where project commands live: a command with the skill's name wins and the
 * skill reads as unknown, as in the listing.
 */
export function loadSkill(name: unknown, opts: { home?: string; cwd?: string } = {}): ToolResult {
  const src = readSlashCommandSource(String(name ?? ""), opts);
  if (!src || src.kind !== "skill") {
    return { content: `skill sconosciuta: ${name}. Usa solo i nomi elencati nel prompt di sistema.`, isError: true };
  }
  return { content: truncate(src.body, 60_000) };
}

/**
 * Esegue un tool e restituisce ciò che il modello leggerà.
 *
 * Gli errori NON vengono sollevati: tornano come `isError: true` con il testo
 * del problema. È il patto di Anthropic per i tool, e ha una ragione — un
 * agente che riceve «il file non esiste» corregge il tiro da solo, mentre
 * un'eccezione gli fa sparire il turno sotto i piedi.
 */
export async function executeTool(
  name: string,
  input: Record<string, any>,
  ctx: ToolContext,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "read_file": {
        const { path: p, outside } = resolveReadPath(ctx, String(input.path));
        if (!existsSync(p)) return { content: `file non trovato: ${outside ? p : input.path}`, isError: true };
        requireNotTopicsSecret(p, String(input.path));
        const st = statSync(p);
        if (st.isDirectory()) return { content: `${input.path} è una directory, non un file`, isError: true };
        // The format comes from the bytes, never the extension: a `.png`
        // that is really a JPEG (measured: 13 of 568 files in one Darkroom
        // tree) is identified here. Resize/recompression is no longer this
        // tool's job: every image, from any source, goes through
        // `toolResultContent` (`image-normalize.ts`) from here on.
        const shape = imageShape(p);
        if (shape && shape.format) {
          const bytes = readFileSync(p);
          const id = imageContentId(bytes);
          const views = ctx.imageViews?.(id) ?? 0;
          if (views >= MAX_IMAGE_VIEWS) return { content: imageRefusal(String(input.path)), isError: true };
          return {
            content: `${imageCaption(String(input.path), shape.width, shape.height)}\n${imageViewNote(id, views)}`,
            images: [{ mediaType: `image/${shape.format}`, data: bytes.toString("base64"), label: String(input.path) }],
          };
        }
        // Outside the workspace only a raster image is readable, and only as
        // an image: whatever else got this far never reaches the text read.
        if (outside) return { content: `percorso fuori dalla workspace: ${input.path}`, isError: true };
        const raw = readFileSync(p, "utf-8");
        const lines = raw.split("\n");
        const start = Math.max(0, (Number(input.offset) || 1) - 1);
        const end = input.limit ? start + Number(input.limit) : lines.length;
        const slice = lines.slice(start, end);
        if (slice.join("\n").length > MAX_READ_BYTES) {
          return { content: `file troppo grande: usa offset/limit (${st.size} byte)`, isError: true };
        }
        const numbered = slice.map((l, i) => `${String(start + i + 1).padStart(6)}\t${l}`).join("\n");
        return { content: numbered || "(file vuoto)" };
      }

      case "write_file": {
        const p = safeWritePath(ctx, String(input.path));
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, String(input.content ?? ""));
        return { content: `scritto ${input.path} (${String(input.content ?? "").length} byte)` };
      }

      case "edit_file": {
        const p = safeWritePath(ctx, String(input.path));
        if (!existsSync(p)) return { content: `file non trovato: ${input.path}`, isError: true };
        const raw = readFileSync(p, "utf-8");
        const old = String(input.old ?? "");
        if (!old) return { content: "`old` non può essere vuoto", isError: true };
        const n = raw.split(old).length - 1;
        // Zero e molti sono due errori diversi, e dirlo aiuta il modello a
        // correggersi: nel primo caso ha sbagliato il testo, nel secondo deve
        // allargare il contesto.
        if (n === 0) return { content: `\`old\` non trovato in ${input.path}`, isError: true };
        if (n > 1) return { content: `\`old\` compare ${n} volte in ${input.path}: aggiungi contesto per renderlo unico`, isError: true };
        writeFileSync(p, raw.replace(old, String(input.new ?? "")));
        return { content: `modificato ${input.path}` };
      }

      case "bash": {
        const cwd = input.cwd ? safePath(ctx, String(input.cwd)) : resolve(ctx.workspace);
        const { out, code, annullato } = await runCommand(
          "/bin/bash", ["-lc", guardedCommand(String(input.command), resolve(ctx.workspace))],
          cwd, resolveBashTimeoutMs(input.timeout, ctx.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS), ctx.signal,
          { ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}), command: String(input.command), killNote: BASH_TIMEOUT_HINT },
          ctx.onOutput,
        );
        const body = truncate(out.trim() || "(nessun output)");
        // Annullato non è fallito: `[exit null]` racconterebbe un comando
        // andato male, e manderebbe a cercare un guasto che non c'è stato.
        if (annullato) return { content: body, isError: true };
        // Il codice d'uscita si riporta SEMPRE quando non è zero: senza, un
        // test fallito e un test passato hanno lo stesso aspetto.
        return code === 0 ? { content: body } : { content: `[exit ${code}]\n${body}`, isError: code !== 0 };
      }

      case "grep": {
        // Links followed, then checked (`search-root.ts`): the server reads, not the agent.
        const where = resolveSearchRoot(ctx.workspace, input.path ? safePath(ctx, String(input.path)) : ctx.workspace);
        if (!where.ok) return { content: where.reason, isError: true };
        const args = ["-rn", "--color=never"];
        if (input.glob) args.push(`--include=${String(input.glob)}`);
        for (const ex of protectedDirExcludes(where.root, where.home)) args.push(`--exclude-dir=${ex}`);
        args.push("-e", String(input.pattern), where.root); // `-e`: a leading `-` is a pattern, not an option
        const { out, code } = await runCommand("/usr/bin/grep", args, resolve(ctx.workspace), 30_000);
        // grep esce 1 quando non trova niente: è una risposta, non un errore.
        if (code === 1 && !out.trim()) return { content: "nessuna corrispondenza" };
        return { content: truncate(out.trim() || "nessuna corrispondenza") };
      }

      case "glob": {
        const root = input.path ? safePath(ctx, String(input.path)) : resolve(ctx.workspace);
        // In-process, no shell: a read-only tool whose pattern reached `bash` ran commands.
        const found = await globFiles(root, String(input.pattern ?? ""), { within: ctx.workspace, signal: ctx.signal });
        if (!found.ok) return { content: found.reason, isError: true };
        return { content: truncate(globAnswer(found)) };
      }

      // THE PLAN IS THE RESULT: this tool writes nothing and runs nothing.
      //
      // Its whole job is to put the list in the transcript, where the client
      // already renders it (a call named `todo_write` carrying `todos` becomes
      // the todo card and the sticky strip above the composer, via
      // `deriveToolDetail`). So the only work here is refusing a shape that
      // would render as an empty card, and answering with a tally the model can
      // check itself against.
      case "todo_write": {
        const raw = input.todos;
        if (!Array.isArray(raw) || raw.length === 0) {
          return { content: "`todos` must be a non-empty array of {content, status}", isError: true };
        }
        const items: Array<{ content: string; status: string }> = [];
        for (const t of raw) {
          const content = String((t as Record<string, unknown>)?.content ?? "").trim();
          const status = String((t as Record<string, unknown>)?.status ?? "");
          if (!content) return { content: "every todo needs a non-empty `content`", isError: true };
          if (status !== "pending" && status !== "in_progress" && status !== "completed") {
            return { content: `unknown status "${status}" for "${content}": use pending, in_progress or completed`, isError: true };
          }
          items.push({ content, status });
        }
        const n = (s: string) => items.filter((t) => t.status === s).length;
        const running = n("in_progress");
        // MORE THAN ONE STEP IN PROGRESS IS SAID, NOT REFUSED. It costs the
        // model a round to fix a list that is already on screen and already
        // readable, and the point of the rule is focus, not validity.
        const note = running > 1 ? ` (${running} at once: keep one)` : "";
        return { content: `plan updated: ${n("completed")} done, ${running} in progress${note}, ${n("pending")} pending, ${items.length} total` };
      }

      // READING THE WEB IS NOT RUNNING IT, and the scheme check is where that
      // sentence is enforced. `file://` here would be a way to read anything on
      // the disk through a tool that stays open in «ask» mode, walking straight
      // around the workspace perimeter every other file tool respects; the same
      // goes for `data:` and the rest. Two lines, one real hole closed.
      case "web_fetch": {
        let u: URL;
        try { u = new URL(String(input.url ?? "")); }
        catch { return { content: `not a valid URL: ${input.url}`, isError: true }; }
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          return { content: `only http and https: ${u.protocol} is not fetched (to read a local file use read_file)`, isError: true };
        }
        const cap = Math.min(Math.max(Number(input.max_chars) || MAX_OUTPUT_CHARS, 1_000), 200_000);
        return await fetchAsText(u, cap, ctx.signal, ctx.onOutput);
      }

      // Il corpo di una skill NON passa da `read_file`: quella è murata dentro
      // la workspace, e le skill stanno in casa dell'utente (`~/.agents/skills`).
      // Il cancello sui nomi è in `slash-command-source.ts` e non si riscrive qui.
      case "skill":
        return loadSkill(input.name);

      default:
        return { content: `tool sconosciuto: ${name}`, isError: true };
    }
  } catch (err) {
    return { content: err instanceof Error ? err.message : String(err), isError: true };
  }
}
