#!/usr/bin/env bun
/**
 * HOW MUCH EACH HARNESS RULE AND HOOK EARNS ITS KEEP:
 *   bun scripts/harness-usage.ts report [--projects <dir>] [--settings <file>...] [--days N] [--json]
 *   bun scripts/harness-usage.ts decide <id> keep|cut [--note <text>] [--decisions <file>]
 *   bun scripts/harness-usage.ts apply [--settings <file>...] [--decisions <file>]
 *
 * It reads the session transcripts of an agent CLI (JSONL, one folder per
 * project) and counts, for every hook and every instruction file, how often it
 * fired in the last N days and whether a firing stopped real harm:
 *
 *   - stopped: a blocking hook rejected a tool call and the agent then did
 *     something different (the action was blocked or corrected), a Stop hook
 *     explicitly prevented the stop, or a context hook was followed by the
 *     action it asked for;
 *   - noise: it fired and changed nothing (failed to run, a non-blocking
 *     error, output nobody acted on, a block the agent repeated unchanged);
 *   - never fired: declared in a settings file, zero events in the window.
 *
 * Instruction files cannot be blocked: every line gets its own verdict. A line a
 * hook block quoted is stopped, with the blocks as proof; a line no block quotes is
 * unmeasurable (a measurement gap, never "noise" by default); a file no session
 * loaded is never fired.
 *
 * Scope: the transcript format is the Claude Code JSONL one (assistant tool_use,
 * user tool_result, `attachment` and `system` events). Any other harness needs its
 * own reader; `--projects` only changes where the Claude Code folders are.
 *
 * Cuts are a proposal. `apply` only touches what has a recorded `cut` decision
 * and refuses everything else.
 */
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { homedir } from "node:os";
import { join } from "node:path";

export type Verdict = "stopped" | "noise" | "never_fired";
export type RuleVerdict = "stopped" | "unmeasurable" | "never_fired";

export interface Evidence {
  at: string;
  session: string;
  detail: string;
}

export interface HookReport {
  id: string;
  event: string;
  fired: number;
  stopped: number;
  noise: number;
  verdict: Verdict;
  examples: Evidence[];
}

export interface RuleReport {
  /** the instruction line itself */
  line: string;
  /** stopped: a hook block quoted it; unmeasurable: loaded but no block quotes it, so nothing proves it useful or useless; never_fired: the file never loaded. */
  verdict: RuleVerdict;
  /** how many hook blocks quoted it (stopped) or how many sessions loaded it (otherwise) */
  count: number;
  /** two examples: the quoting blocks for stopped, the loading sessions otherwise */
  examples: string[];
}

export interface InstructionReport {
  path: string;
  chars: number;
  sessionsLoaded: number;
  rules: RuleReport[];
}

export interface UsageReport {
  windowDays: number;
  hooks: HookReport[];
  instructions: InstructionReport[];
}

interface Line {
  [key: string]: unknown;
}

interface Tally {
  event: string;
  fired: number;
  stopped: number;
  noise: number;
  stoppedEx: Evidence[];
  noiseEx: Evidence[];
}

/**
 * One id per hook script: the same script reaches the transcripts under many
 * paths (a node home, a temp home of a test) and with an event argument.
 * Placeholder ids the CLI invents (`command hook 3`, `callback`, a bare event
 * name) carry no script and return null.
 */
export function hookGroupId(raw: string): string | null {
  const text = raw.trim();
  if (!text || /^(command hook \d+|callback)$/i.test(text)) return null;
  if (/^(UserPromptSubmit|Stop|SessionStart|SessionEnd|PreToolUse|PostToolUse|Notification|PreCompact|SubagentStop)(:[\w.*-]+)?$/.test(text)) return null;
  if (/^https?:\/\//.test(text)) return text.replace(/^(https?:\/\/)[^/]+/, "$1<host>");
  const inline = /^bun -e\s+['"]?(.{0,50})/.exec(text);
  if (inline) return `bun -e ${inline[1].replace(/\s+/g, " ")}...`;
  // the first script path wins, wherever it sits in a compound command (`[ -x s.sh ] && s.sh`, `bun s.ts`, `bash s.sh`)
  const script = /(?:^|[\s"'=])((?:[^\s"'|;&<>]*[\\/])?[^\s"'|;&<>\\/]+\.(?:sh|py|ts))(?=$|[\s"';&|<>)])/.exec(text);
  if (script) return script[1].split(/[\\/]/).pop() ?? script[1];
  if (/^curl\b/.test(text)) {
    const url = /https?:\/\/[^\s"']+/.exec(text);
    return url ? url[0].replace(/^(https?:\/\/)[^/]+/, "$1<host>") : "curl";
  }
  // a prompt hook has no script: a short hash of its text is a stable id
  return `prompt-${createHash("sha1").update(text).digest("hex").slice(0, 8)}`;
}

const BLOCK_RE = /^(\w+(?::[\w.*-]+)?) hook error: \[([\s\S]*?)\]: ([\s\S]*)$/;

/** Transcripts untouched since `sinceMs` cannot hold an event of the window: skip them by mtime. */
export function listTranscripts(projectsDir: string, sinceMs = 0): string[] {
  if (!existsSync(projectsDir)) return [];
  const out: string[] = [];
  for (const folder of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    for (const file of readdirSync(join(projectsDir, folder.name))) {
      if (!file.endsWith(".jsonl")) continue;
      const full = join(projectsDir, folder.name, file);
      if (sinceMs > 0 && statSync(full).mtimeMs < sinceMs) continue;
      out.push(full);
    }
  }
  return out;
}

/** The commands a settings file declares as hooks, with the event each is bound to. */
export function declaredHooks(settingsPath: string): Array<{ event: string; command: string }> {
  if (!existsSync(settingsPath)) return [];
  let parsed: { hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>> };
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return [];
  }
  const out: Array<{ event: string; command: string }> = [];
  for (const [event, groups] of Object.entries(parsed.hooks ?? {})) {
    for (const group of groups ?? []) {
      for (const hook of group.hooks ?? []) if (hook.command) out.push({ event, command: hook.command });
    }
  }
  return out;
}

/** Read a transcript in 1 MB chunks, one JSON line at a time; lines dated before `sinceMs` are dropped as they are read. */
function parseLines(file: string, sinceMs = 0): Line[] {
  const out: Line[] = [];
  const take = (raw: string) => {
    if (!raw) return;
    try {
      const line = JSON.parse(raw) as Line;
      const ts = Date.parse(String(line.timestamp ?? ""));
      if (!Number.isNaN(ts) && ts < sinceMs) return;
      out.push(line);
    } catch {
      // a half-written last line is expected while a session runs
    }
  };
  const fd = openSync(file, "r");
  try {
    const chunkBuffer = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    for (let n = readSync(fd, chunkBuffer, 0, chunkBuffer.length, null); n > 0; n = readSync(fd, chunkBuffer, 0, chunkBuffer.length, null)) {
      const parts = (rest + decoder.write(chunkBuffer.subarray(0, n))).split("\n");
      rest = parts.pop() ?? "";
      for (const raw of parts) take(raw);
    }
    take(rest + decoder.end());
  } finally {
    closeSync(fd);
  }
  return out;
}

function toolUses(line: Line): Array<{ name: string; input: string }> {
  const content = (line.message as { content?: unknown } | undefined)?.content;
  if (line.type !== "assistant" || !Array.isArray(content)) return [];
  return content
    .filter((c) => c?.type === "tool_use")
    .map((c) => ({ name: String(c.name), input: JSON.stringify(c.input ?? {}) }));
}

/** Pull every tool_result block text out of a user line, keyed by its tool_use id. */
function toolResults(line: Line): Array<{ id: string; text: string }> {
  const content = (line.message as { content?: unknown } | undefined)?.content;
  if (line.type !== "user" || !Array.isArray(content)) return [];
  return content
    .filter((c) => c?.type === "tool_result")
    .map((c) => ({
      id: String(c.tool_use_id ?? ""),
      text: typeof c.content === "string" ? c.content : JSON.stringify(c.content ?? ""),
    }));
}

/** A Stop hook that blocked the stop reaches the agent as a user line: `Stop hook feedback:\n[<command>]: <message>`. */
function stopFeedback(line: Line): { command: string; message: string } | null {
  if (line.type !== "user") return null;
  const content = (line.message as { content?: unknown } | undefined)?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n") : "";
  const m = /^\s*Stop hook feedback:\s*\[([\s\S]*?)\]: ([\s\S]*)$/.exec(text);
  return m ? { command: m[1], message: m[2] } : null;
}

export function buildReport(opts: {
  projectsDir: string;
  settingsFiles?: string[];
  days?: number;
  now?: number;
}): UsageReport {
  const days = opts.days ?? 30;
  const since = (opts.now ?? Date.now()) - days * 86_400_000;
  const counters = new Map<string, Tally>();
  const declared = new Set<string>();
  const tally = (rawId: string, event: string): Tally => {
    const id = hookGroupId(rawId);
    // a placeholder id, or a hashed prompt text that no settings file declares, has no hook to judge:
    // count into a scratch tally nobody reports
    if (!id || (id.startsWith("prompt-") && !declared.has(id))) return { event, fired: 0, stopped: 0, noise: 0, stoppedEx: [], noiseEx: [] };
    let t = counters.get(id);
    if (!t) {
      t = { event, fired: 0, stopped: 0, noise: 0, stoppedEx: [], noiseEx: [] };
      counters.set(id, t);
    }
    return t;
  };
  const declaredList = (opts.settingsFiles ?? []).flatMap(declaredHooks);
  for (const hook of declaredList) {
    const id = hookGroupId(hook.command);
    if (id) declared.add(id);
  }
  for (const hook of declaredList) tally(hook.command, hook.event);

  const instructionChars = new Map<string, number>();
  const instructionSessions = new Map<string, Set<string>>();
  // a block is evidence for an instruction line only when the agent action changed after it
  const blocks: Array<{ message: string; changed: boolean }> = [];
  const instructionBodies = new Map<string, string>();

  const mark = (id: string, event: string, kind: "stopped" | "noise", ev: Evidence) => {
    const t = tally(id, event);
    t.fired += 1;
    t[kind] += 1;
    const list = kind === "stopped" ? t.stoppedEx : t.noiseEx;
    if (list.length < 2) list.push(ev);
  };

  for (const file of listTranscripts(opts.projectsDir, since)) {
    const lines = parseLines(file, since);
    const session = file.split(/[\\/]/).pop()?.replace(".jsonl", "") ?? file;
    const known = new Set<string>();
    for (const l of lines) {
      const a = l.attachment as { command?: string } | undefined;
      if (a?.command) known.add(a.command);
    }
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const at = String(l.timestamp ?? "");
      const ts = Date.parse(at);
      if (!Number.isNaN(ts) && ts < since) continue;
      const attachment = l.attachment as Record<string, unknown> | undefined;

      if (attachment?.type === "instructions" && Array.isArray(attachment.files)) {
        for (const f of attachment.files as Array<{ path: string; content?: string }>) {
          // every worktree of a project carries its own copy of the same file: count them as one
          const key = f.path.replace(/\\/g, "/").replace(/\/worktrees\/([^/]+)\/[^/]+\//, "/worktrees/$1/*/");
          instructionChars.set(key, f.content?.length ?? 0);
          // the transcript carries the text the agent saw: a file gone from this checkout is still covered
          if (f.content) instructionBodies.set(key, f.content);
          if (!instructionSessions.has(key)) instructionSessions.set(key, new Set());
          instructionSessions.get(key)?.add(session);
        }
      }

      if (attachment?.type === "hook_success" || attachment?.type === "hook_non_blocking_error") { // allow-italian: transcript event name, not a comment
        const id = String(attachment.command ?? attachment.hookName);
        const event = String(attachment.hookEvent ?? "");
        const ev = { at, session, detail: String(attachment.stderr || attachment.stdout || "").slice(0, 200) };
        const failed = attachment.type === "hook_non_blocking_error" || Number(attachment.exitCode) !== 0; // allow-italian: transcript event name, not a comment
        if (failed) mark(id, event, "noise", ev);
        else tally(id, event).fired += 1;
      }

      if (attachment?.type === "hook_blocking_error") {
        const be = (attachment.blockingError ?? {}) as { blockingError?: string; command?: string };
        const id = String(be.command ?? attachment.command ?? attachment.hookName ?? "");
        const message = String(be.blockingError ?? attachment.stderr ?? "");
        const event = String(attachment.hookEvent ?? "").split(":")[0];
        // a Stop block is explicit by construction; a tool block counts unless the agent retried the identical call
        const blockedUse = lines.slice(Math.max(0, i - 6), i).flatMap(toolUses).pop();
        const next = lines.slice(i + 1, i + 15).flatMap(toolUses)[0];
        const repeated = event !== "Stop" && Boolean(blockedUse && next && next.name === blockedUse.name && next.input === blockedUse.input);
        blocks.push({ message, changed: !repeated });
        mark(id, event, repeated ? "noise" : "stopped", { at, session, detail: message.slice(0, 200) });
      }

      if (attachment?.type === "hook_additional_context") {
        const id = lines
          .slice(Math.max(0, i - 3), i + 1)
          .map((p) => (p.attachment as { command?: string } | undefined)?.command)
          .filter(Boolean)
          .pop();
        if (!id) continue;
        const event = String(attachment.hookEvent ?? "");
        const text = (Array.isArray(attachment.content) ? attachment.content.join(" ") : String(attachment.content ?? "")).slice(0, 200);
        // the nudge counted as a firing above; it only counts as stopped when the agent then acted on it
        const next = lines.slice(i + 1, i + 12).flatMap(toolUses)[0];
        const followed = Boolean(next && /spawn_agent|delegate|Agent/.test(next.name));
        const t = tally(id, event);
        if (followed) {
          t.stopped += 1;
          if (t.stoppedEx.length < 2) t.stoppedEx.push({ at, session, detail: `${text} -> ${next?.name}` });
        } else {
          t.noise += 1;
          if (t.noiseEx.length < 2) t.noiseEx.push({ at, session, detail: text });
        }
      }

      if (l.type === "system" && l.subtype === "stop_hook_summary") {
        const infos = (l.hookInfos as Array<{ command: string }> | undefined) ?? [];
        const errors = (l.hookErrors as string[] | undefined) ?? [];
        const context = (l.hookAdditionalContext as string[] | undefined) ?? [];
        // Only an explicit block of the stop counts as stopping: output the agent merely saw
        // (a notification, fed-back context) changed nothing, and errors mean the hook failed to run.
        const acted = l.preventedContinuation === true;
        const detail = String(l.stopReason || context.join(" ") || errors.join(" ")).slice(0, 200);
        for (const info of infos) {
          const ev = { at, session, detail };
          if (acted) mark(info.command, "Stop", "stopped", ev);
          else mark(info.command, "Stop", "noise", ev);
        }
      }

      const feedback = stopFeedback(l);
      if (feedback) {
        blocks.push({ message: feedback.message, changed: true });
        mark(feedback.command, "Stop", "stopped", { at, session, detail: feedback.message.slice(0, 200) });
      }

      for (const res of toolResults(l)) {
        const m = BLOCK_RE.exec(res.text);
        if (!m) continue;
        const [, label, rawCommand, message] = m;
        const command = [...known].find((k) => res.text.startsWith(`${label} hook error: [${k}]`)) ?? rawCommand;
        const blockedUse = lines
          .slice(Math.max(0, i - 6), i)
          .flatMap(toolUses)
          .pop();
        const next = lines.slice(i + 1, i + 15).flatMap(toolUses)[0];
        const repeated = Boolean(blockedUse && next && next.name === blockedUse.name && next.input === blockedUse.input);
        const ev = { at, session, detail: message.slice(0, 200) };
        blocks.push({ message, changed: !repeated });
        mark(command, label.split(":")[0], repeated ? "noise" : "stopped", ev);
      }
    }
  }

  const hooks: HookReport[] = [...counters.entries()].map(([id, t]) => {
    const verdict: Verdict = t.fired === 0 ? "never_fired" : t.stopped > 0 ? "stopped" : "noise";
    return {
      id,
      event: t.event,
      fired: t.fired,
      stopped: t.stopped,
      noise: t.noise,
      verdict,
      examples: verdict === "stopped" ? t.stoppedEx : t.noiseEx,
    };
  });

  const instructions: InstructionReport[] = [...instructionSessions.entries()].map(([path, sessions]) => {
    const body = instructionBodies.get(path) ?? (existsSync(path) ? readFileSync(path, "utf8") : "");
    const loaded = [...sessions];
    const rules: RuleReport[] = body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && !line.startsWith("<!--"))
      .map((line) => {
        // a quoted token must be specific: a short word like `date` would match any block text
        const tokens = [...line.matchAll(/`([^`]{6,})`/g)].map((m) => m[1]);
        const quoting = blocks.filter((b) => b.changed && tokens.some((tok) => b.message.includes(tok))).map((b) => b.message);
        if (quoting.length > 0) {
          return { line: line.slice(0, 160), verdict: "stopped" as RuleVerdict, count: quoting.length, examples: quoting.slice(0, 2).map((b) => b.slice(0, 160)) };
        }
        const verdict: RuleVerdict = loaded.length === 0 ? "never_fired" : "unmeasurable";
        return { line: line.slice(0, 160), verdict, count: loaded.length, examples: loaded.slice(0, 2).map((id) => `loaded in session ${id}, no hook block quotes it`) };
      });
    return { path, chars: instructionChars.get(path) ?? 0, sessionsLoaded: sessions.size, rules };
  });

  return { windowDays: days, hooks, instructions };
}

export interface Decision {
  id: string;
  choice: "keep" | "cut";
  note: string;
  at: string;
}

export function readDecisions(file: string): Decision[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Decision[]) : [];
}

export function recordDecision(file: string, id: string, choice: "keep" | "cut", note = ""): void {
  const all = readDecisions(file).filter((d) => d.id !== id);
  all.push({ id, choice, note, at: new Date().toISOString() });
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
}

/** Cut decisions that `apply` cannot execute: an instruction line lives in a markdown file the user owns, so it is never edited automatically. */
export function unappliedCuts(removed: string[], decisionsFile: string): string[] {
  return readDecisions(decisionsFile)
    .filter((d) => d.choice === "cut" && !removed.some((c) => c === d.id || hookGroupId(c) === d.id))
    .map((d) => d.id);
}

/** Remove from the settings files only the hooks with a recorded `cut` decision (by script id as the report shows it, or by full command). Returns the removed ids. */
export function applyCuts(settingsFiles: string[], decisionsFile: string): string[] {
  const cuts = new Set(
    readDecisions(decisionsFile)
      .filter((d) => d.choice === "cut")
      .map((d) => d.id),
  );
  const removed: string[] = [];
  if (cuts.size === 0) return removed;
  for (const file of settingsFiles) {
    if (!existsSync(file)) continue;
    const settings = JSON.parse(readFileSync(file, "utf8")) as {
      hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
    };
    let changed = false;
    for (const groups of Object.values(settings.hooks ?? {})) {
      for (const group of groups) {
        const before = group.hooks?.length ?? 0;
        group.hooks = (group.hooks ?? []).filter((h) => {
          const cut = h.command !== undefined && (cuts.has(h.command) || cuts.has(hookGroupId(h.command) ?? ""));
          if (cut && h.command) removed.push(h.command);
          return !cut;
        });
        if ((group.hooks?.length ?? 0) !== before) changed = true;
      }
    }
    if (changed) {
      copyFileSync(file, `${file}.before-harness-cut`);
      writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
    }
  }
  return removed;
}

export function renderMarkdown(report: UsageReport): string {
  const label: Record<Verdict | RuleVerdict, string> = { stopped: "ha fermato", noise: "rumore", never_fired: "mai scattato", unmeasurable: "non misurabile" }; // allow-italian: the verdict words of the report
  const rows = report.hooks.map(
    (h) => `| \`${h.id.slice(0, 80).replace(/\|/g, "/")}\` | ${h.event} | ${h.fired} | ${h.stopped} | ${h.noise} | ${label[h.verdict]} |`,
  );
  const proposals = report.hooks
    .filter((h) => h.verdict !== "stopped")
    .map((h) => `- \`${h.id.slice(0, 100)}\`: ${h.fired} firings\n${h.examples.map((e) => `  - ${e.at} ${e.session}: ${e.detail}`).join("\n") || "  - (no events)"}`);
  const ruleProposals = report.instructions.flatMap((r) =>
    r.rules
      .filter((x) => x.verdict !== "stopped")
      .map((x) => `- \`${r.path.replace(/\|/g, "/")}\` "${x.line.slice(0, 100)}": ${label[x.verdict]}, ${x.count} sessions\n${x.examples.map((e) => `  - ${e}`).join("\n") || "  - (no events)"}`),
  );
  const cell = (t: string) => t.replace(/\|/g, "/");
  const instruction = report.instructions.flatMap((r) =>
    r.rules.map((x) => `| ${cell(r.path)} | ${cell(x.line)} | ${x.count} | ${label[x.verdict]} | ${cell(x.examples.join(" ; "))} |`),
  );
  return [
    `# Harness usage, last ${report.windowDays} days`,
    "",
    "## Hooks",
    "| hook | event | fired | stopped | noise | verdict |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    "## Instruction lines",
    "| file | line | count | verdict | two examples |",
    "|---|---|---|---|---|",
    ...instruction,
    "",
    "## Proposed cuts (hooks that never stopped harm)",
    ...proposals,
    "",
    "## Instruction lines no hook block quotes (review by hand: not measurable from transcripts)",
    ...ruleProposals,
  ].join("\n");
}

function flagValues(args: string[], flag: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === flag && args[i + 1]) out.push(args[i + 1]);
  });
  return out;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const projects = flagValues(rest, "--projects")[0] ?? join(homedir(), ".claude", "projects");
  const settings = flagValues(rest, "--settings");
  const settingsFiles = settings.length ? settings : [join(homedir(), ".claude", "settings.json")];
  const decisions = flagValues(rest, "--decisions")[0] ?? join(homedir(), ".topics", "harness-cut-decisions.json");
  if (cmd === "report") {
    const report = buildReport({
      projectsDir: projects,
      settingsFiles,
      days: Number(flagValues(rest, "--days")[0] ?? 30),
    });
    console.log(rest.includes("--json") ? JSON.stringify(report, null, 2) : renderMarkdown(report));
  } else if (cmd === "decide") {
    const choice = rest[1];
    if (!rest[0] || (choice !== "keep" && choice !== "cut")) {
      console.error("usage: decide <id> keep|cut [--note <text>]");
      process.exit(2);
    }
    recordDecision(decisions, rest[0], choice, flagValues(rest, "--note")[0] ?? "");
  } else if (cmd === "apply") {
    const removed = applyCuts(settingsFiles, decisions);
    console.log(removed.length ? `removed ${removed.length}: ${removed.join(", ")}` : "nothing to apply: no cut decision recorded");
    const skipped = unappliedCuts(removed, decisions);
    if (skipped.length) console.log(`not applied (no matching hook in the settings files; instruction lines are never edited automatically, remove them by hand): ${skipped.join(", ")}`);
  } else {
    console.error("usage: report | decide | apply");
    process.exit(2);
  }
}
