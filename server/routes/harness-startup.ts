/**
 * `GET  /api/harness-startup[?session=<id>]`  → HarnessStartupResponse: what a new
 *       Claude Code session read before its first word, layer by layer (CTX-START-01).
 *       Without `session`, the most recently active session with a recorded request.
 * `POST /api/harness-startup/switch` { deny, on } | { skill, state } → { ok, changed, backup, settings }:
 *       one rule of the user settings' `permissions.deny`, or one `skillOverrides` key (CTX-START-02).
 *
 * The switch writes Claude Code's own `settings.json`: it reads the file at the
 * moment of the write (never the settings the page last saw), keeps a copy of
 * exactly those bytes aside, edits only that one entry as text (every other
 * byte stays) and replaces the file atomically. A file that is not valid JSON
 * is never written (409).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import type { AppContext, RouteHandler } from "../types";
import { claudeConfigHome } from "../memory/stores";
import { latestJcode, jcodeHome, listRollouts, measureCodexRollout, measureNative, readRolloutHead, type RuleConflict } from "../context/startup-harnesses";
import { latestSnapshot, turnToolsSize } from "../context/snapshots";
import { codexSessionsRoot } from "../lib/codex-session";
import { defaultPaths, readRegistry } from "./agent-config";
import { listTranscripts, measureTranscript, RECORDED_SINCE, type TranscriptFile } from "../context/startup";
import { jsonArrayAdd, jsonArrayRemove, jsonDelete, jsonSet, JsonShapeError } from "../lib/json-text-edit";
import {
  SKILL_STATES,
  type HarnessStartupResponse,
  type HarnessStartupSettings,
  type HarnessStartupSwitch,
  type SkillState,
  STARTUP_HARNESSES,
  type Startup,
  type StartupHarness,
  type StartupRecent,
} from "../../shared/harness-startup";

export interface HarnessStartupDeps {
  /** Claude Code's config folder (`CLAUDE_CONFIG_DIR` or `~/.claude`). */
  configHome: () => string;
  now: () => Date;
  /** Codex's sessions folder, jcode's data folder, the newest envelope Topics assembled, and the rule contradictions already found. */
  codexRoot?: () => string;
  jcodeHome?: () => string;
  latestEnvelope?: () => ReturnType<typeof latestSnapshot>;
  conflicts?: () => RuleConflict[];
}

/** The contradictions the agent registry check already reports, as text plus the files they name. */
function registryConflicts(): RuleConflict[] {
  try {
    return readRegistry(defaultPaths()).issues
      .filter((i) => i.type === "source-contradiction" && Array.isArray(i.sources))
      .map((i) => ({ text: i.text, sources: [...i.sources!] }));
  } catch {
    return [];
  }
}

const defaultDeps = (): HarnessStartupDeps => ({ configHome: () => claudeConfigHome(), now: () => new Date() });

const RECENT_SESSIONS = 10;
/** Transcripts examined per request, newest first: a harness older than the record would otherwise make every file a candidate. */
const SCAN_LIMIT = 50;
/** A server (`mcp__srv`), one of its tools (`mcp__srv__tool`), or a built-in tool (`Bash`). */
const DENY_RULE = /^mcp__[\w.-]+(__[\w.-]+)?$|^[A-Z][A-Za-z]+$/;
const SKILL_NAME = /^[\w.:-]+$/;
const SESSION_ID = /^[\w-]+$/;

/** The switch the body asks for, or the reason it is refused. */
export function parseSwitch(body: unknown): HarnessStartupSwitch | string {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  if ("deny" in b) {
    if (typeof b.deny !== "string" || !DENY_RULE.test(b.deny)) return "deny must be mcp__<server>[__<tool>] or a tool name";
    if (typeof b.on !== "boolean") return "on must be true or false";
    return { deny: b.deny, on: b.on };
  }
  if ("skill" in b) {
    if (typeof b.skill !== "string" || !SKILL_NAME.test(b.skill)) return "skill must be a skill name";
    if (!SKILL_STATES.includes(b.state as SkillState)) return `state must be one of ${SKILL_STATES.join(", ")}`;
    return { skill: b.skill, state: b.state as SkillState };
  }
  return "expected { deny, on } or { skill, state }";
}

/** The settings text with the switch applied; only that one entry differs. */
export function applySwitch(text: string, sw: HarnessStartupSwitch): string {
  if ("deny" in sw) {
    return sw.on ? jsonArrayRemove(text, ["permissions", "deny"], sw.deny) : jsonArrayAdd(text, ["permissions", "deny"], sw.deny);
  }
  return sw.state === "on" ? jsonDelete(text, ["skillOverrides", sw.skill]) : jsonSet(text, ["skillOverrides", sw.skill], sw.state);
}

export function settingsOf(parsed: unknown): HarnessStartupSettings {
  const s = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const permissions = s.permissions && typeof s.permissions === "object" ? (s.permissions as Record<string, unknown>) : {};
  const deny = Array.isArray(permissions.deny) ? permissions.deny.filter((r): r is string => typeof r === "string") : [];
  const overrides = s.skillOverrides && typeof s.skillOverrides === "object" ? (s.skillOverrides as Record<string, unknown>) : {};
  const skillOverrides = Object.fromEntries(Object.entries(overrides).filter((e): e is [string, string] => typeof e[1] === "string"));
  return { deny, skillOverrides };
}

/** The file's text and its parse; `text` is null when the file does not exist, `parsed` undefined when it is not JSON. */
export function readSettingsFile(file: string): { text: string | null; parsed?: unknown } {
  if (!existsSync(file)) return { text: null, parsed: {} };
  const text = readFileSync(file, "utf8");
  try {
    return { text, parsed: JSON.parse(text) };
  } catch {
    return { text };
  }
}

export const isObject = (v: unknown): boolean => !!v && typeof v === "object" && !Array.isArray(v);

export function createHarnessStartupRouter(
  ctx: Pick<AppContext, "json" | "requestIdentity">,
  deps: HarnessStartupDeps = defaultDeps(),
): RouteHandler {
  // Measures by transcript, valid while the file's mtime is unchanged.
  const cache = new Map<string, { mtimeMs: number; startup: Startup | null }>();

  async function measured(file: TranscriptFile, touched: Set<string>): Promise<Startup | null> {
    touched.add(file.path);
    const hit = cache.get(file.path);
    if (hit && hit.mtimeMs === file.mtimeMs) return hit.startup;
    const startup = await measureTranscript(file.path).catch(() => null);
    cache.set(file.path, { mtimeMs: file.mtimeMs, startup });
    return startup;
  }

  async function startupResponse(session: string | null): Promise<Response> {
    const home = deps.configHome();
    const files = listTranscripts(join(home, "projects"));
    const touched = new Set<string>();
    const recent: StartupRecent[] = [];
    const serverNames: Record<string, string> = {};
    // Newest first: a name already learned from a newer session is kept.
    const learn = (s: Startup | null) => { for (const [id, name] of Object.entries(s?.serverNames ?? {})) serverNames[id] ??= name; };
    let latest: Startup | null = null;
    for (const file of files.slice(0, SCAN_LIMIT)) {
      if (recent.length >= RECENT_SESSIONS) break;
      // One session can be recorded under two project folders (a path reached through a symlink): list it once, newest copy.
      if (recent.some((r) => r.session === file.session)) continue;
      const s = await measured(file, touched);
      if (!s) continue;
      learn(s);
      latest ??= s;
      recent.push({ session: s.session, at: s.at, total: s.total, estimated: s.estimated, cwd: s.cwd });
    }
    if (session) {
      const file = files.find((f) => f.session === session);
      if (!file) return ctx.json({ error: "unknown session" }, 404);
      latest = await measured(file, touched);
      learn(latest);
    }
    for (const path of cache.keys()) if (!touched.has(path)) cache.delete(path);
    const { parsed } = readSettingsFile(join(home, "settings.json"));
    const body: HarnessStartupResponse = {
      harness: "claude-code",
      latest,
      recent,
      settings: settingsOf(parsed),
      settingsInvalid: !isObject(parsed),
      serverNames,
      recordedSince: RECORDED_SINCE,
      switchable: true,
    };
    return ctx.json(body);
  }

  const recentOf = (s: Startup): StartupRecent => ({ session: s.session, at: s.at, total: s.total, estimated: s.estimated, cwd: s.cwd });

  /** Topics' own engine, Codex and jcode: measured, or the row says what is missing. Never a switch. */
  async function otherHarnessResponse(harness: Exclude<StartupHarness, "claude-code">, session: string | null): Promise<Response> {
    const conflicts = (deps.conflicts ?? registryConflicts)();
    let latest: Startup | null = null;
    let recent: StartupRecent[] = [];
    let missing: HarnessStartupResponse["missing"];
    if (harness === "topics") {
      const envelope = (deps.latestEnvelope ?? latestSnapshot)();
      if (envelope) { latest = measureNative(envelope, conflicts, turnToolsSize(envelope.topicId)); recent = [recentOf(latest)]; }
      else missing = { reason: "no-session", how: "send one message in any topic" };
    } else if (harness === "codex") {
      const files = listRollouts((deps.codexRoot ?? codexSessionsRoot)());
      for (const file of files.slice(0, SCAN_LIMIT)) {
        if (recent.length >= RECENT_SESSIONS) break;
        const s = measureCodexRollout(await readRolloutHead(file.path).catch(() => []), file.session, conflicts);
        if (!s) continue;
        recent.push(recentOf(s));
        latest ??= s;
        if (file.session === session) latest = s;
      }
      if (!latest) missing = { reason: files.length ? "no-request" : "no-session", how: "run a Codex session; its rollout records the instructions" };
    } else {
      const found = latestJcode((deps.jcodeHome ?? jcodeHome)());
      if (found.startup) { latest = found.startup; recent = [recentOf(latest)]; }
      else missing = { reason: found.sessions ? "no-request" : "no-session", how: "jcode session records carry no request text, so there is nothing to measure" };
    }
    const body: HarnessStartupResponse = {
      harness, switchable: false, latest, recent, settings: { deny: [], skillOverrides: {} }, settingsInvalid: false, serverNames: {}, recordedSince: RECORDED_SINCE,
      ...(missing ? { missing } : {}),
    };
    return ctx.json(body);
  }

  /** The file's text and the same text with the switch applied, or the 409 that refuses to write it. */
  function edited(read: { text: string | null; parsed?: unknown }, sw: HarnessStartupSwitch): { text: string; next: string } | Response {
    if (!isObject(read.parsed)) return ctx.json({ error: "settings.json is not a valid JSON object: not written" }, 409);
    const text = read.text ?? "{}\n";
    try {
      return { text, next: applySwitch(text, sw) };
    } catch (err) {
      if (err instanceof JsonShapeError) return ctx.json({ error: `settings.json: ${err.message}: not written` }, 409);
      throw err;
    }
  }

  function switchSetting(sw: HarnessStartupSwitch): Response {
    const home = deps.configHome();
    const file = join(home, "settings.json");
    // Read now, right before writing: the CLI or the person may have changed the file since the page loaded it.
    const current = readSettingsFile(file);
    const planned = edited(current, sw);
    if (planned instanceof Response) return planned;
    if (planned.next === planned.text) return ctx.json({ ok: true, changed: false, backup: null, settings: settingsOf(current.parsed) });

    // Write through a symlinked settings file to its target, never over the link.
    const target = current.text === null ? file : realpathSync(file);
    let backup: string | null = null;
    if (current.text !== null) {
      // The copy is the very text the edit starts from, so it is the version the rename replaces.
      const dir = join(home, "backups", "topics-harness");
      mkdirSync(dir, { recursive: true });
      // Two switches in the same millisecond must not overwrite the first copy, which holds the older text.
      const stamp = deps.now().toISOString().replace(/[:.]/g, "-");
      backup = join(dir, `settings.json.${stamp}.bak`);
      for (let n = 1; existsSync(backup); n++) backup = join(dir, `settings.json.${stamp}-${n}.bak`);
      writeFileSync(backup, current.text, { mode: statSync(target).mode & 0o777 });
    }

    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.topics-${process.pid}-${Date.now()}.tmp`;
    writeFileSync(tmp, planned.next, { mode: current.text === null ? 0o644 : statSync(target).mode & 0o777 });
    renameSync(tmp, target);
    return ctx.json({ ok: true, changed: true, backup, settings: settingsOf(JSON.parse(planned.next)) });
  }

  return async function harnessStartupRouter(req, url, pathname, method) {
    if (!pathname.startsWith("/api/harness-startup")) return null;

    if (method === "GET" && pathname === "/api/harness-startup") {
      const session = url.searchParams.get("session");
      if (session !== null && !SESSION_ID.test(session)) return ctx.json({ error: "invalid session id" }, 400);
      const harness = url.searchParams.get("harness") ?? "claude-code";
      if (!(STARTUP_HARNESSES as readonly string[]).includes(harness)) return ctx.json({ error: "unknown harness" }, 400);
      if (harness !== "claude-code") return otherHarnessResponse(harness as Exclude<StartupHarness, "claude-code">, session);
      return startupResponse(session);
    }

    if (method === "POST" && pathname === "/api/harness-startup/switch") {
      // The user settings decide what every Claude Code session may do: only the owner changes them.
      if (ctx.requestIdentity?.(req)?.role === "guest") return ctx.json({ error: "guest_forbidden" }, 403);
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return ctx.json({ error: "invalid JSON body" }, 400);
      }
      const sw = parseSwitch(body);
      if (typeof sw === "string") return ctx.json({ error: sw }, 400);
      return switchSetting(sw);
    }

    return null;
  };
}
