/**
 * The one argument worth showing on a tool row while the model is still
 * writing the call: the file being written, the command being run, the URL
 * being fetched.
 *
 * Shared by the two runtimes that stream a tool's input before running it:
 * the Claude Code CLI (`claude-code.ts`, `--include-partial-messages`) and the
 * native engine (`native/agent-loop.ts`, `input_json_delta`). Without it the
 * row reads `Shell` with an empty `$ ` until the last byte of the input lands:
 * measured on the native runtime on 2026-10-04, 22 calls out of 62 in twenty
 * minutes, up to 36.9 s of an empty row.
 *
 * A call that writes a file also shows the END of its text as it arrives
 * (CHAT-TOOL-19).
 */
import { isFileEditTool, isFileWriteTool } from "../../shared/tool-detail";

/**
 * How often a still-streaming input is looked at. 50 ms is one tick of the
 * reader's eye, not a delay they can feel (it was 500 ms, which wrote a
 * command in lumps), and bounds the broadcast rate on a large input to 20/s.
 */
export const PARTIAL_ARGS_EMIT_MS = 50;

/**
 * How long until a still-streaming input is looked at again, `shown` being the
 * characters already sent. Every look sends the whole argument again: at a fixed
 * 50 ms a heredoc of 10 KB would put 200 KB/s on the wire and in the turn's
 * journal. Past 1,000 characters the pace slows with the length, 20 KB/s at most.
 */
export function partialArgsEvery(shown: number): number {
  return Math.max(PARTIAL_ARGS_EMIT_MS, Math.floor(shown / 20));
}

/** Primary input fields, in priority order. */
const PARTIAL_PRIMARY_KEYS = ["file_path", "filePath", "path", "command", "cmd", "url", "pattern", "query"] as const;

/**
 * Pull the first primary field out of a partial input-JSON buffer.
 *
 * By default only a COMPLETE `"key":"value"` counts (closing quote present),
 * so a value still mid-stream is ignored until done: that is the CLI's
 * contract, where the primary key is short and streams first.
 *
 * With `open: true` a value still being written counts too, cut at the last
 * whole character: a heredoc of forty lines is ONE value, and waiting for its
 * closing quote means waiting for the whole call. An escape split across two
 * chunks (`\`, `\u12`) is dropped until the rest arrives, so the row never
 * shows a backslash that is not in the command.
 */
export function extractPrimaryToolArg(
  buf: string,
  opts: { open?: boolean } = {},
): { key: string; value: string } | null {
  for (const key of PARTIAL_PRIMARY_KEYS) {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(")?`);
    const m = re.exec(buf);
    if (!m) continue;
    const closed = m[2] === '"';
    if (!closed && !opts.open) continue;
    const raw = closed ? m[1]! : m[1]!.replace(/\\u[0-9a-fA-F]{0,3}$/, "");
    if (!closed && raw === "") continue;
    try {
      return { key, value: JSON.parse(`"${raw}"`) as string };
    } catch {
      return { key, value: raw };
    }
  }
  return null;
}

/** How much of a file being written travels at each look: more than the row's eight lines need. */
export const PARTIAL_BODY_CHARS = 2_000;

/** The fields that hold a file's text, in the order a call writes them. */
const BODY_KEYS = { write: ["content"], edit: ["old_string", "old", "new_string", "new"] } as const;

/** The value of the string that opens at `from`, up to its last whole character; `null` when it does not read. */
function openStringAt(buf: string, from: number): string | null {
  let end = from;
  for (;;) {
    end = buf.indexOf('"', end);
    if (end < 0) { end = buf.length; break; }
    let slashes = 0;
    while (buf[end - 1 - slashes] === "\\") slashes++;
    if (slashes % 2 === 0) break;
    end++;
  }
  const raw = buf.slice(from, end);
  // An escape cut in two (`\`, `\u12`) waits for the rest of it.
  for (let cut = 0; cut <= 5 && cut <= raw.length; cut++) {
    try {
      const text = JSON.parse(`"${raw.slice(0, raw.length - cut)}"`) as string;
      return /[\ud800-\udbff]$/.test(text) ? text.slice(0, -1) : text;
    } catch { /* one character less */ }
  }
  return null;
}

/** The end of a file's text, whole lines of it, and how many lines are above. */
export function partialBody(text: string): { tail: string; above: number } {
  if (text.length <= PARTIAL_BODY_CHARS) return { tail: text, above: 0 };
  let cut = text.length - PARTIAL_BODY_CHARS;
  if (/[\udc00-\udfff]/.test(text[cut]!)) cut++;
  const line = text.indexOf("\n", cut);
  if (line >= 0 && line < text.length - 1) cut = line + 1;
  return { tail: text.slice(cut), above: text.slice(0, cut).split("\n").length - 1 };
}

/**
 * What a call still being written can already show: its primary field and, for
 * a tool that writes a file, the end of the text being written.
 *
 * `lines_above` goes with that text and with nothing else. It says the text is a
 * piece and not the file: `deriveToolDetail` reads it, so a call cut halfway
 * never passes for a whole file.
 */
export function extractPartialToolArgs(name: string, buf: string): Record<string, string | number> | null {
  const primary = extractPrimaryToolArg(buf, { open: true });
  const args: Record<string, string | number> = primary ? { [primary.key]: primary.value } : {};
  const keys = isFileWriteTool(name) ? BODY_KEYS.write : isFileEditTool(name) ? BODY_KEYS.edit : null;
  if (keys) {
    // The last one is the one being written. A key inside a text cannot match: its quotes are escaped.
    const last = [...buf.matchAll(new RegExp(`"(${keys.join("|")})"\\s*:\\s*"`, "g"))].at(-1);
    const text = last && openStringAt(buf, last.index + last[0].length);
    if (last && text) {
      const { tail, above } = partialBody(text);
      args[last[1]!] = tail;
      args.lines_above = above;
    }
  }
  return Object.keys(args).length > 0 ? args : null;
}

/** The characters a partial update carries, for `partialArgsEvery`. */
export function partialArgsLength(args: Record<string, string | number> | undefined): number {
  return Object.values(args ?? {}).reduce<number>((n, v) => n + (typeof v === "string" ? v.length : 0), 0);
}

/** Do two partial updates say the same thing? */
export function samePartialArgs(a: Record<string, string | number> | undefined, b: Record<string, string | number>): boolean {
  return !!a && Object.keys(a).length === Object.keys(b).length && Object.entries(b).every(([k, v]) => a[k] === v);
}
