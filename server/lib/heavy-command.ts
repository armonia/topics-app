/**
 * THE ONE RECOGNISER OF HEAVY SHELL COMMANDS.
 *
 * Mirrors the pattern the external-harness hook uses (suites, builds, type
 * checks, lint, ffmpeg), so a command is "heavy" the same way whoever launches
 * it. Topics sessions put a heavy command in the machine-wide line
 * (`services/heavy-slot-default.ts`) before it starts; a light one (`ls`,
 * `git status`) never touches the line.
 *
 * The line looks at what a command LAUNCHES: `which ffmpeg`, a path or a text
 * that names a tool weighs nothing. A command that sends a reply to a person
 * (`jc s`) never stands in it. The cases are in `heavy-command.cases.json`,
 * read by the tests of both engines.
 */

import { withoutQuotedData } from "./command-text";

const END = String.raw`([\s;&|)\`]|$)`;
const PKG = String.raw`(pnpm|npm|yarn|bun)\s+(run\s+)?`;

// Where a program is launched from. `native/turn-host/src/command_text.rs` holds the same text.
const ARG = String.raw`[^\s;&|()'"]+`;
const VALUE = String.raw`(${ARG}|"[^"]*"|'[^']*')`;
const OPT = String.raw`-[^\s;&|()'"]*`;
const ASSIGN = String.raw`[A-Za-z_][A-Za-z0-9_]*\+?=("[^"]*"|'[^']*'|[^\s;&|()'"]*)`;
const SSH = String.raw`ssh(\s+(-[bcDEeFIiJLlmOopQRSWw]\s*${VALUE}|${OPT}))*\s+${ARG}`;
/** What may stand between the start of a command and its program: assignments, keywords, wrappers and runners. */
const PREFIX = "(" + [
  ASSIGN,
  String.raw`(then|do|else|elif|if|while|until|!)`,
  String.raw`(sudo|env|time|nice|nohup|timeout|xargs|exec|stdbuf|ionice|caffeinate|setsid|parallel|unbuffer|with-network-secrets)(\s+(-[ugI]\s+${ARG}|${OPT}|[0-9][0-9.]*[smhd]?|\{\}))*`,
  String.raw`command(\s+-p)?`,
  String.raw`(npx|bunx|pnpm|yarn|npm|bun)(\s+((--cwd|--filter|--package|-C|-p|-F|workspace)\s+${ARG}|${OPT}|exec|dlx|x|run))*`,
  String.raw`(python[0-9.]*\s+-m|node(\s+${OPT})*)`,
  String.raw`(uv|poetry|pipenv|pdm|rye|hatch)\s+run(\s+${OPT})*`,
  String.raw`(docker|podman)\s+(run|exec)(\s+((-v|-w|-e|-p|-u|--name|--entrypoint)\s+${VALUE}|${OPT}))*\s+${ARG}`,
  SSH,
].join("|") + String.raw`)\s+`;
/** A quoted text that something runs: `bash -c`, `ssh host`, `offload`, `execSync(`. */
const QUOTE_RUN = String.raw`((-[A-Za-z]*c|(^|[\s;&|(])(eval|offload|echo)|${SSH})\s+["']|(Sync|exec|system|spawn|popen|run|call|check_output)\(\s*\[?\s*["'])`;
const START = String.raw`((^|[\n;&|{}\`])\s*["']?|\(\s*|(-exec(dir)?|\sin\s+${ARG}\))\s+|${QUOTE_RUN}\s*)`;
const AT = String.raw`${START}(${PREFIX})*`;
const PATH = String.raw`([^\s;&|()<>'"\`=]*/)?`;
const END_OF_NAME = String.raw`([\s;&|)<>\`'"]|$)`;
const TOOLS = "(vitest|jest|pytest|tsc|tsgo|eslint|knip|ffmpeg)";
/** A tool weighs when it is the program: by name or path, or found by `$(which …)` and given arguments. */
const LAUNCHED = [
  new RegExp(`${AT}${PATH}${TOOLS}${END_OF_NAME}`),
  new RegExp(String.raw`${AT}\$\((which|command\s+-v)\s+${TOOLS}\)["']?\s+`),
  new RegExp(String.raw`${AT}${PATH}spec-flow\s`),
];
/** A reply to a person: it never waits, whatever else the command does. */
const SENDS_A_REPLY = new RegExp(String.raw`${AT}${PATH}jc\s+(s|send|send-to)${END_OF_NAME}`);

const HEAVY: RegExp[] = [
  /playwright\s+test/,
  /cypress\s+run/,
  new RegExp(`${PKG}(test|e2e|build|typecheck|type-check|lint|knip|check:deadcode(-prod)?)([:\\s;&|)\`]|$)`),
  /cargo(\s+\+\S+)?\s+(tauri\s+)?(test|nextest|build|check|clippy|run|bench|install)/,
  /go\s+test/,
  new RegExp(String.raw`(^|[^\w-])(astro|vite|next|nuxt)\s+build${END}`),
  /(^|[\s;&|('"])bun\s+test(\s|$|['"])/,
  // Launchers the card "one proof" matrix pins: a browser, a VM, a dev server.
  /chromium\.launch|playwright\s+(install|codegen)|(^|[\s;&|(])(chromium|chrome|google-chrome)(-browser)?\s+--headless/,
  /(^|[\s;&|('"])(colima|limactl|podman\s+machine)\s+start/,
  /(^|[^\w-])next\s+dev(\s|[;&|)`'"]|$)/,
];

/** A language server is not a check: `tsc --lsp` stays light. A command only named in a quoted text is not run. */
export function isHeavyCommand(command: string): boolean {
  const text = withoutQuotedData(command).replace(/(tsgo|tsc)\s+--lsp/g, "");
  if (SENDS_A_REPLY.test(text)) return false;
  return HEAVY.some((re) => re.test(text)) || LAUNCHED.some((re) => re.test(text));
}

/** A short line for the queue: the command's first 80 characters. */
export function heavyLabel(command: string): string {
  return command.replace(/\s+/g, " ").trim().slice(0, 80);
}
