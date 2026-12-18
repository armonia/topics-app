/**
 * `pre-tool` hook command for Topics' lifecycle hooks (and any harness that
 * speaks the same protocol: JSON on stdin, exit 2 + reason on stderr).
 *
 * Wire it in `$TOPICS_HOME/hooks.json`:
 *   { "event": "pre-tool", "tool": "bash", "cmd": "bun /path/to/scripts/offload-guard-hook.ts" }
 * and set the routing command in `$TOPICS_HOME/offload-guard.json`
 * (`{ "offloadCommand": "offload" }`); with it empty the guard is off.
 * Anything that goes wrong lets the command pass.
 */
import { existsSync, readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { decideOffload, parseOffloadGuardConfig } from "../server/lib/offload-guard";
import { topicsHome } from "../server/services/daemon-state";

function main(): number {
  try {
    const payload = JSON.parse(readFileSync(0, "utf8")) as Record<string, any>;
    const toolInput = (payload.tool_input ?? payload) as Record<string, unknown>;
    const command = typeof toolInput.command === "string" ? toolInput.command : "";
    const configPath = join(topicsHome(), "offload-guard.json");
    const config = parseOffloadGuardConfig(existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : undefined);
    if (process.env.OFFLOAD_GUARD_COMMAND) config.offloadCommand = process.env.OFFLOAD_GUARD_COMMAND;
    const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
    const verdict = decideOffload(
      { command, cwd, timeoutMs: Number(toolInput.timeout) || undefined, toolName: typeof payload.tool_name === "string" ? payload.tool_name : undefined },
      config,
      {
        loadPerCore: loadavg()[0]! / Math.max(1, cpus().length),
        readScript: (ref, base) => {
          const path = ref.startsWith("~/") ? join(process.env.HOME ?? "", ref.slice(2)) : isAbsolute(ref) ? ref : resolve(base, ref);
          try { return readFileSync(path, "utf8"); } catch { return undefined; }
        },
      },
    );
    if (verdict.action === "block") {
      process.stderr.write(`${verdict.reason}\n`);
      return 2;
    }
    if (verdict.hint) process.stderr.write(`${verdict.hint}\n`);
    return 0;
  } catch {
    return 0;
  }
}

process.exit(main());
