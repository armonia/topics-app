/**
 * Generic offload guard: decides whether a bash command of an agent may run on
 * this machine or has to be sent elsewhere (a faster box, a node).
 *
 * It is a pure decision over the text the shell executes (`scripts/offload-strip.ts`),
 * driven by configuration. The command that routes work (`offloadCommand`) is
 * what varies between users: with it empty the guard is OFF and everything
 * passes, so nobody gets a guard they did not set up.
 *
 * Decision, in order:
 *  - commands that launch an agent, already routed commands and non-commands pass;
 *  - HEAVY (test suites, builds, e2e, long computations) is refused with the
 *    reason and the routed form, at any load; LIGHT (type-check, lint) passes
 *    with a low-priority hint and is refused above the load ceiling;
 *  - heavy work passes when it opts out with `OFFLOAD=local OFFLOAD_WHY="<category>: <reason>"`
 *    (closed list of categories, free text alone is not enough) or runs in a
 *    configured local-only repo; both still stop above the load ceiling.
 * The text is also read inside launched scripts (`bash x.sh`, `./x.sh`), up to 3
 * levels, because suites mostly run inside a wrapper.
 */
import { basename } from "node:path";
import { stripExecuted } from "../../scripts/offload-strip";

export interface OffloadGuardConfig {
  /** Command that routes work elsewhere, e.g. `offload`. Empty = guard off. */
  offloadCommand: string;
  /** Refuse local work above this 1-minute load per core. */
  strainPerCore: number;
  /** Repo names (last path component) whose suites cannot run elsewhere. */
  localOnlyRepos: string[];
  /** Categories accepted in `OFFLOAD_WHY`. */
  localReasonCategories: string[];
  /** First words that launch an agent: their prompt may quote a test command. */
  agentLaunchers: string[];
}

export const DEFAULT_OFFLOAD_GUARD_CONFIG: OffloadGuardConfig = {
  offloadCommand: "",
  strainPerCore: 3,
  localOnlyRepos: [],
  localReasonCategories: ["service", "platform", "output"],
  agentLaunchers: ["codex", "claude", "jcode", "delegate"],
};

export interface OffloadGuardInput {
  command: string;
  cwd?: string;
  /** The tool's own timeout, in ms. */
  timeoutMs?: number;
  /** The tool that carries the command (`run_command` runs in background). */
  toolName?: string;
}

export interface OffloadGuardContext {
  /** 1-minute load average divided by the number of cores. */
  loadPerCore: number;
  /** Text of a script file, or undefined when it is not readable. */
  readScript?: (path: string, baseDir: string) => string | undefined;
}

export type OffloadVerdict =
  | { action: "pass"; note?: string; hint?: string }
  | { action: "block"; reason: string };

const WS = "\\s";
const END = "([\\s;&|)`]|$)";
const HEAVY = new RegExp(
  `playwright${WS}+test|(^|[^\\w-])(vitest|jest)${END}|cypress${WS}+run|(pnpm|npm|yarn|bun)${WS}+(run${WS}+)?(test|e2e|build)([:\\s;&|)\`]|$)|pytest|cargo${WS}+(test|build)|go${WS}+test|(^|[^\\w-])(astro|vite|next|nuxt)${WS}+build${END}`,
);
const LIGHT = new RegExp(
  `(^|[^\\w.-])(tsc|tsgo|eslint|knip)${END}|(pnpm|npm|yarn|bun)${WS}+(run${WS}+)?(typecheck|type-check|lint|knip|check:deadcode)([:\\s;&|)\`]|$)`,
);
const INTERPRETER = /(^|[\s;&|(/])(bun|node|deno|tsx|ts-node|python3?(\.[0-9]+)?|ruby|Rscript|julia)\s+([^-\s]|-\s|-$)/;
const COMPUTE_IMPORT = /(^|[\s;])(import|from)\s+(cv2|numpy|torch|scipy|sklearn|onnxruntime|tensorflow|jax)([\s.,;]|$)/m;
const LONG_RUN_SECONDS = 120;
const MAX_SCRIPT_DEPTH = 3;

function firstWord(command: string): string {
  const rest = command.replace(/^\s*(cd\s+[^;&|]+(&&|;)\s*)?((\w+=\S*|timeout\s+\d+)\s+)*/, "");
  return basename(rest.split(/\s+/)[0] ?? "");
}

function findHit(text: string): { kind: "core" | "light"; hit: string } | undefined {
  const t = text.replace(/(tsgo|tsc)\s+--lsp/g, "");
  const core = HEAVY.exec(t);
  if (core) return { kind: "core", hit: core[0].replace(/^[^\w]/, "").trim() };
  const light = LIGHT.exec(t);
  if (light) return { kind: "light", hit: light[0].replace(/^[^\w]/, "").trim() };
  return undefined;
}

function scriptRefs(text: string): string[] {
  const re = /(?:(?:^|[\s;&|(])(?:bash|sh|zsh)\s+|^|[;&|]\s*)("?\$\w+"?\/)?\.?\.?\/?[\w./~-]+\.(?:sh|bash)/g;
  const refs: string[] = [];
  for (const m of text.matchAll(re)) {
    const tail = /[^\s;&|]+$/.exec(m[0]);
    if (tail) refs.push(tail[0].replace(/"/g, ""));
  }
  return refs;
}

function safeExecText(text: string): string {
  try { return stripExecuted(text); } catch { return text; }
}

function longComputeReason(input: OffloadGuardInput, scripted: string): string | undefined {
  const timeoutArg = /(^|[\s;&|(])timeout\s+(-\S+\s+)*(\d+)([sm]?)/.exec(input.command);
  const seconds = timeoutArg ? Number(timeoutArg[3]) * (timeoutArg[4] === "m" ? 60 : 1) : 0;
  if ((input.timeoutMs ?? 0) > LONG_RUN_SECONDS * 1000) return `timeout ${Math.round((input.timeoutMs ?? 0) / 1000)} s`;
  if (seconds > LONG_RUN_SECONDS) return `timeout ${seconds} s`;
  if (input.toolName === "run_command") return "in background";
  if (COMPUTE_IMPORT.test(`${input.command}\n${scripted}`)) return "compute libraries";
  return undefined;
}

function localOnlyRepo(cwd: string | undefined, config: OffloadGuardConfig): boolean {
  if (!cwd || config.localOnlyRepos.length === 0) return false;
  return cwd.split("/").some((part) => part !== "" && config.localOnlyRepos.includes(part));
}

export function decideOffload(input: OffloadGuardInput, config: OffloadGuardConfig, ctx: OffloadGuardContext): OffloadVerdict {
  const { offloadCommand } = config;
  if (!offloadCommand || !input.command.trim()) return { action: "pass" };
  if (config.agentLaunchers.includes(firstWord(input.command))) return { action: "pass" };

  const executed = safeExecText(input.command);
  let found = findHit(executed);
  let scripted = "";
  let queue = scriptRefs(executed).map((ref) => ({ ref, base: input.cwd ?? "." }));
  const seen = new Set<string>();
  for (let depth = 0; queue.length && depth < MAX_SCRIPT_DEPTH; depth++) {
    const next: typeof queue = [];
    for (const { ref, base } of queue) {
      const key = `${base}\0${ref}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const body = ctx.readScript?.(ref, base);
      if (body === undefined) continue;
      const text = safeExecText(body.split("\n").slice(0, 200).join("\n"));
      scripted += `\n${text}`;
      if (!found) {
        const inner = findHit(text);
        if (inner) found = { kind: inner.kind, hit: `${inner.hit} (in ${ref})` };
      }
      for (const nested of scriptRefs(text)) next.push({ ref: nested, base });
    }
    queue = next;
  }

  if (!found) {
    const interpreter = INTERPRETER.exec(`${executed}\n${scripted}`);
    const why = interpreter ? longComputeReason(input, scripted) : undefined;
    if (interpreter && why) found = { kind: "core", hit: `long computation: ${interpreter[2]} (${why})` };
  }
  if (!found) return { action: "pass" };

  const { kind, hit } = found;
  const routed = new RegExp(`(^|[\\s;&|(/])${offloadCommand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+-`);
  if (routed.test(input.command)) return { action: "pass", note: "already routed" };

  const overCeiling = ctx.loadPerCore > config.strainPerCore;
  const ceiling = (): OffloadVerdict => ({
    action: "block",
    reason: `Machine over its load ceiling (${ctx.loadPerCore.toFixed(1)} per core, ceiling ${config.strainPerCore}): ${hit} does not start here, whatever the reason. Run it with \`${offloadCommand} -- <command>\`, or again when the load drops.`,
  });

  if (kind === "light") {
    if (overCeiling) return ceiling();
    if (/\b(nice|taskpolicy)\b/.test(executed)) return { action: "pass" };
    return { action: "pass", hint: `${hit} is a type-check or lint: it stays here, at low priority. Put \`nice -n 10\` in front.` };
  }

  const categories = config.localReasonCategories.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const whyRe = new RegExp(`OFFLOAD_WHY=("(${categories}):\\s*[^"]{5,}"|'(${categories}):\\s*[^']{5,}'|(${categories}):\\S{5,})`);
  if (input.command.includes("OFFLOAD=local") && whyRe.test(input.command)) {
    // `output:` covers one build whose output is needed here, never a suite.
    const outputOnly = /OFFLOAD_WHY=["']?output:/.test(input.command);
    const isSuite = new RegExp(`${WS}*(playwright${WS}+test|(vitest|jest)|(pnpm|npm|yarn|bun)${WS}+(run${WS}+)?(test|e2e))`).test(executed);
    if (!outputOnly || (/build/.test(hit) && !isSuite)) {
      return overCeiling ? ceiling() : { action: "pass", note: "OFFLOAD=local with a reason" };
    }
  }
  if (!/build/.test(hit) && localOnlyRepo(input.cwd, config)) {
    return overCeiling ? ceiling() : { action: "pass", note: "local-only repo" };
  }

  return {
    action: "block",
    reason: [
      `Heavy work runs elsewhere, at any load: ${hit}.`,
      `Run it again as: ${offloadCommand} -- <command>`,
      `If it has to run here, put OFFLOAD=local OFFLOAD_WHY="<category>: <reason>" in front. Categories, and no other: ${config.localReasonCategories.join(", ")}.`,
    ].join("\n"),
  };
}

/** Config from a parsed JSON object over the defaults; unknown or ill-typed fields are ignored. */
export function parseOffloadGuardConfig(raw: unknown): OffloadGuardConfig {
  const config = { ...DEFAULT_OFFLOAD_GUARD_CONFIG };
  if (!raw || typeof raw !== "object") return config;
  const r = raw as Record<string, unknown>;
  const strings = (v: unknown): string[] | undefined =>
    Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
  if (typeof r.offloadCommand === "string") config.offloadCommand = r.offloadCommand.trim();
  if (typeof r.strainPerCore === "number" && r.strainPerCore > 0) config.strainPerCore = r.strainPerCore;
  config.localOnlyRepos = strings(r.localOnlyRepos) ?? config.localOnlyRepos;
  config.localReasonCategories = strings(r.localReasonCategories) ?? config.localReasonCategories;
  config.agentLaunchers = strings(r.agentLaunchers) ?? config.agentLaunchers;
  return config;
}
