import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * THE ENVIRONMENT AN AGENT'S COMMANDS RUN IN: the server's own, cleaned.
 *
 * The server reads secrets from its environment (`TOPICS_LICENSE_TOKEN` in
 * `licenza.ts`, the providers' API keys). None of them belongs to the agent:
 * the Claude Code CLI is spawned with this environment
 * (`providers/claude-code.ts` `buildSafeEnv`), so its `Bash` tool never sees
 * them, and a `run_command` process (`routes/processes.ts`) is spawned with the
 * same one, so the command runs as it would in that `Bash`. Spawned with the
 * whole `process.env`, `run_command env` printed the server's secrets into the
 * log, the panel and the wake row saved in the chat.
 *
 * The allowlist is the rule, the blocklist the cross-check: a `*_TOKEN` added
 * to the list by mistake still stays out.
 */

const ENV_ALLOWLIST = [
  "PATH", "HOME", "TERM", "LANG", "LC_ALL", "LC_CTYPE",
  "NODE_ENV", "TZ", "USER", "SHELL", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "ANTHROPIC_API_KEY",
  // Windows: where a CLI keeps its login and finds the system. Without APPDATA
  // `gh` reads no hosts.yml and answers "not logged into any GitHub hosts"; on
  // the PC node (09/11) five cards came back empty for "gh not authenticated"
  // with gh logged in. Paths and machine facts, no secrets. Absent on macOS.
  "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT",
  "TEMP", "TMP", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "CommonProgramFiles", "USERNAME", "USERDOMAIN",
  "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];

const ENV_DENY_PATTERNS = [
  /API_KEY/i, /TOKEN/i, /SECRET/i, /PASSWORD/i,
  /PRIVATE_KEY/i, /CREDENTIAL/i, /AUTH/i,
];

/** The CLI authenticates with it: the one secret the agent's process carries. */
const ENV_DENY_EXCEPTIONS = new Set(["ANTHROPIC_API_KEY"]);

/** The allowlisted variables of `source` that pass the blocklist. */
export function agentBaseEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOWLIST) {
    const value = source[key];
    if (!value) continue;
    if (!ENV_DENY_EXCEPTIONS.has(key) && ENV_DENY_PATTERNS.some((p) => p.test(key))) continue;
    env[key] = value;
  }
  const nodeOptions = preloadNodeOptions(source);
  if (nodeOptions) env.NODE_OPTIONS = nodeOptions;
  return env;
}

/**
 * The one place that says where the browser preload lives (pw-offload, kept in
 * ~/.claude). It moves `chromium.launch` to the PC or the cloud node, so a
 * script an agent runs does not open chrome on the Mac.
 */
export function pwPreloadPath(source: NodeJS.ProcessEnv = process.env): string {
  // runtime-dep-ok: optional, used only when the file exists on this machine (existsSync below).
  return join(source.HOME ?? homedir(), ".claude/setup/shared/pw-offload/preload.cjs");
}

/**
 * NODE_OPTIONS with the preload in front, for every node the agent's shell
 * starts, scripts included. In the environment and not in the command: the
 * native bash has no hook that rewrites the command (06/12, 8 chrome on the Mac
 * from `zsh esegui.sh`). Lazy, ~1 ms when no browser is launched. Absent on a
 * machine without the file, and off with PW_OFFLOAD=off. The server's own
 * NODE_OPTIONS stays out, as before.
 */
function preloadNodeOptions(source: NodeJS.ProcessEnv): string | null {
  if (source.PW_OFFLOAD === "off") return null;
  const path = pwPreloadPath(source);
  return existsSync(path) ? `--require=${path}` : null;
}
