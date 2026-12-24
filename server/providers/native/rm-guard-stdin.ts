/**
 * What the rm guard knows about text that travels on stdin: the body of a
 * heredoc, a here-string, and what a plain `echo`, `printf` or `cat` writes to
 * a pipe. Pure helpers: they say which text a shell would read, `rm-guard.ts`
 * judges it.
 */

import { basename } from "path";
import type { Node, Redirect, Word } from "unbash";
import { OPAQUE_VARIABLE, wordSkeleton } from "./rm-guard-opaque";

/**
 * Text on stdin. `known` is false when a piece could not be read: it then stands
 * in `source` as an opaque variable. `tooLong` text was dropped: no shell may read it.
 */
export type Feed = { source: string; known: boolean; tooLong?: boolean };

/** A pipe whose groups copy their input twice doubles the text at each step: past this length it is not kept. */
const MAX_FED_TEXT = 128 * 1024;

/** One piece nobody read, and the output of a command nobody read: lines of its own. */
const UNKNOWN: Feed = { source: OPAQUE_VARIABLE, known: false };
const UNKNOWN_OUTPUT: Feed = { source: `${OPAQUE_VARIABLE}\n`, known: false };
const NOTHING: Feed = { source: "", known: true };
const STDIN_PATHS = new Set(["-", "/dev/stdin", "/dev/fd/0"]);

type Literal = (word: Word) => string | null;
type Quoted = Extract<NonNullable<Word["parts"]>[number], { type: "DoubleQuoted" }>;

/** Whether this operand names the stdin of the command itself. */
export function namesStdin(operand: string): boolean {
  return STDIN_PATHS.has(operand);
}

/**
 * The words bash expands in the redirects of any node: each target, and each
 * expansion in the body of an unquoted heredoc. A body expands as inside double
 * quotes, and its plain text is data: only the expansions are handed over.
 */
export function redirectWords(redirects: Redirect[]): (Word | undefined)[] {
  return redirects.flatMap((r) => [
    r.target,
    ...(r.body?.parts ?? []).filter((p) => p.type !== "Literal").map((p): Word => ({
      text: p.text, value: p.text, pos: r.pos, end: r.end,
      parts: [{ type: "DoubleQuoted", text: p.text, parts: [p] as Quoted["parts"] }],
    })),
  ]);
}

/** Words joined as `echo` joins them, the ones the guard cannot resolve kept as their skeleton. */
function wordsFeed(words: Word[], literal: Literal): Feed {
  const values = words.map(literal);
  return { source: words.map((w, i) => values[i] ?? wordSkeleton(w)).join(" "), known: values.every((v) => v !== null) };
}

function joinFeeds(feeds: Feed[]): Feed {
  const known = feeds.every((f) => f.known);
  if (feeds.some((f) => f.tooLong) || feeds.reduce((sum, f) => sum + f.source.length, 0) > MAX_FED_TEXT) return { source: "", known, tooLong: true };
  return { source: feeds.map((f) => f.source).join(""), known };
}

/** The text a heredoc or here-string hands over, or null for any other redirect. */
function redirectFeed(redirect: Redirect, literal: Literal): Feed | null {
  if (redirect.operator === "<<<") return redirect.target ? wordsFeed([redirect.target], literal) : UNKNOWN;
  if (!redirect.operator.startsWith("<<") || redirect.content === undefined) return null;
  // Unquoted, the shell drops a backslash before `$`, a backtick, a backslash or a line end.
  const source = redirect.heredocQuoted ? redirect.content : redirect.content.replace(/\\(?:\n|([$`\\]))/g, (_, kept: string | undefined) => kept ?? "");
  return { source, known: true };
}

/** What these redirects put on stdin, or null when none of them does it with text written in the command. */
export function redirectFeeds(redirects: Redirect[], literal: Literal): Feed[] | null {
  const feeds = redirects.flatMap((r) => redirectFeed(r, literal) ?? []);
  return feeds.length ? feeds : null;
}

const CONTROL: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** The backslash escapes `printf` and `echo -e` read. */
function decodeEscapes(text: string): string {
  return text.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,4})|([\s\S]))/g, (_, hex?: string, unicode?: string, octal?: string, char?: string) => {
    const code = hex ?? unicode;
    if (code) return String.fromCharCode(parseInt(code, 16));
    if (octal) return String.fromCharCode(parseInt(octal, 8) & 0xff);
    return CONTROL[char!] ?? (/["'\\]/.test(char!) ? char! : `\\${char}`);
  });
}

function echoFeed(args: Word[], literal: Literal): Feed {
  let i = 0;
  let escapes = false;
  let lineEnd = "\n";
  for (; i < args.length && /^-[neE]+$/.test(args[i]!.value); i++) {
    const option = args[i]!.value;
    if (option.includes("n")) lineEnd = "";
    if (/[eE]/.test(option)) escapes = option.lastIndexOf("e") > option.lastIndexOf("E");
  }
  const { source, known } = wordsFeed(args.slice(i), literal);
  return { source: (escapes ? decodeEscapes(source) : source) + lineEnd, known };
}

/** `printf` with `%s`, `%b` and `%%`; any other directive is a piece nobody read. */
function formatFeed(args: Word[], literal: Literal): Feed {
  const [head, ...rest] = args[0]?.value === "--" ? args.slice(1) : args;
  const format = head ? literal(head) : null;
  if (format === null || format.startsWith("-")) return { ...wordsFeed(args, literal), known: false };
  const pieces = format.match(/%[-+ #0]*\d*(?:\.\d+)?[\s\S]|[^%]+|%/g) ?? [];
  const values = rest.map((w) => wordsFeed([w], literal));
  const out: Feed[] = [];
  let used = 0;
  let before: number;
  // The format is used again until the arguments are over.
  do {
    before = used;
    for (const piece of pieces) {
      if (piece === "%%") out.push({ source: "%", known: true });
      else if (!piece.startsWith("%")) out.push({ source: decodeEscapes(piece), known: true });
      else {
        const value = values[used++] ?? NOTHING;
        out.push(piece === "%s" ? value : piece === "%b" ? { ...value, source: decodeEscapes(value.source) } : UNKNOWN);
      }
    }
  } while (used > before && used < values.length);
  return joinFeeds(out);
}

/** What `cat` and `tee` write: their input, and for `cat` the files it names, which nobody read. */
function copyFeed(name: string, args: Word[], input: Feed[], literal: Literal): Feed {
  const operands = name === "cat" ? args.map(literal).filter((v) => v === null || v === "-" || !v.startsWith("-")) : [];
  if (operands.length === 0) return input.length ? joinFeeds(input) : UNKNOWN_OUTPUT;
  return joinFeeds(operands.flatMap((v) => (v !== null && namesStdin(v) && input.length ? input : [UNKNOWN_OUTPUT])));
}

/** Whether stdout goes to a plain file instead of the pipe. */
function leavesPipe(redirects: Redirect[], literal: Literal): boolean {
  return redirects.some((r) => {
    const file = r.target && /^&?>[>|]?$/.test(r.operator) && (r.fileDescriptor ?? 1) === 1 && !r.variableName ? literal(r.target) : null;
    return file !== null && !file.startsWith("/dev/");
  });
}

/**
 * What `node` writes on its stdout, `input` being what it reads: `echo`,
 * `printf`, `cat` and `tee`, alone or inside groups, lists, pipes, branches and
 * loops. Whatever else runs there is a piece nobody read.
 */
export function outputFeed(node: Node, input: Feed[], literal: Literal): Feed {
  const all = (nodes: (Node | undefined)[]) => joinFeeds(nodes.flatMap((n) => (n ? [outputFeed(n, input, literal)] : [])));
  switch (node.type) {
    case "Command": {
      if (!node.name || leavesPipe(node.redirects, literal)) return NOTHING;
      const name = basename(literal(node.name) ?? "");
      if (name === "echo") return echoFeed(node.suffix, literal);
      if (name === "printf") return formatFeed(node.suffix, literal);
      return name === "cat" || name === "tee" ? copyFeed(name, node.suffix, redirectFeeds(node.redirects, literal) ?? input, literal) : UNKNOWN_OUTPUT;
    }
    case "Statement":
      if (leavesPipe(node.redirects, literal)) return NOTHING;
      return outputFeed(node.command, redirectFeeds(node.redirects, literal) ?? input, literal);
    case "Pipeline":
      return node.commands.reduce((from, n) => [outputFeed(n, from, literal)], input)[0] ?? UNKNOWN_OUTPUT;
    case "AndOr":
    case "CompoundList":
      return all(node.commands);
    case "Subshell":
    case "BraceGroup":
    case "For":
    case "Select":
    case "ArithmeticFor":
      return all([node.body]);
    case "While":
      return all([node.clause, node.body]);
    case "If":
      return all([node.clause, node.then, node.else]);
    case "Case":
      return all(node.items.map((item) => item.body));
    default:
      return UNKNOWN_OUTPUT;
  }
}
