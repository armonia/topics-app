/**
 * How a card's preview server is started from its worktree.
 *
 * Kept apart from the boot wiring so the choice can be tested on real folders.
 * `preview:worktree` is the contract of a project that knows how to show itself
 * from a freshly born worktree (builds what it needs, uses its own data, listens
 * on `PORT`): when present it wins over the generic scripts. The other three are
 * the heuristic for any frontend.
 */
import { existsSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { installArgv, missingPackageManager, runScriptArgv } from "../lib/project-scripts";
import type { PreviewCommand } from "./preview-manager";

export const PREVIEW_SCRIPT_CANDIDATES = ["preview:worktree", "preview", "dev", "start"];

/** A `preview:worktree` script builds by itself (measured: 97 s of build alone on a loaded Mac), so the wait cap is wide. */
export const PREVIEW_CONTRACT_READY_MS = 300_000;

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: object;
  devDependencies?: object;
}

/**
 * Env override (TOPICS_PREVIEW_CMD / TOPICS_PREVIEW_PATH) wins; otherwise the
 * first present of the candidates in the worktree package.json. null = nothing
 * to start (no package.json, or no matching script).
 */
export function resolvePreviewCommand(
  worktreePath: string,
  env: Record<string, string | undefined> = process.env,
  which: (bin: string) => string | null = Bun.which,
): PreviewCommand | null {
  const local = resolveLocalPreviewCommand(worktreePath, env);
  return local ? onNode(local, worktreePath, env, which) : null;
}

/** Cap on a preview started on the node: the first mirror of the worktree comes before the build. */
export const PREVIEW_ON_NODE_READY_MS = 600_000;

/** The marker a contract script prints with its page: the file it writes stays on the node. */
export const DEEP_LINK_MARKER = "TOPICS_PREVIEW_DEEP_LINK=";

/**
 * THE PREVIEW SERVER RUNS ON THE NODE, NOT ON THE MAC (06/12: a card preview
 * kept `bun server.ts` at 89% CPU with swap at 6.7 of 8 GB). `devremote` is the
 * one tool that decides where a dev server lives: it mirrors the worktree with
 * mutagen, starts the command there and tunnels `{port}` back to 127.0.0.1 of
 * the Mac, so probe, identity gate and screenshot do not change (the tunnel is
 * held by an ssh started in the worktree, which the cwd gate recognises).
 * Install and build happen remotely too, so no local `prepare` is left.
 * When no remote answers devremote exits 69 and the preview falls back to the
 * Mac, with the line written in devremote's own log.
 * Off with `TOPICS_PREVIEW_LOCAL=1`, or where devremote is not installed.
 */
function onNode(
  local: PreviewCommand,
  worktreePath: string,
  env: Record<string, string | undefined>,
  which: (bin: string) => string | null,
): PreviewCommand {
  if (env.TOPICS_PREVIEW_CMD?.trim()) return local;
  const here = withoutLauncher(local, worktreePath);
  if (env.TOPICS_PREVIEW_LOCAL === "1") return here;
  const remoteRunner = which("devremote");
  if (!remoteRunner) return here;
  const q = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
  const line = (argv: string[]) => argv.map(q).join(" ");
  // The copy on the node never carries node_modules (devremote ignores them): install there every time, a no-op when current.
  const steps = [installArgv(worktreePath), local.cmd].map(line).join(" && ");
  const remote = `export PATH=$HOME/.bun/bin:$PATH PORT={port}; ${steps}`;
  const linkFile = local.deepLinkFile ? q(local.deepLinkFile) : "/dev/null";
  const script =
    `${q(remoteRunner)} --target node --port {port} --no-install -- ${q(remote)} 2>&1 | ` +
    `while IFS= read -r l; do printf '%s\\n' "$l"; case "$l" in ${DEEP_LINK_MARKER}*) printf '%s' "\${l#${DEEP_LINK_MARKER}}" > ${linkFile} ;; esac; done; ` +
    `rc=\${PIPESTATUS[0]}; if [ "$rc" = 69 ]; then echo "$(date '+%F %T') RICADUTA anteprima sul Mac: nessun nodo $PWD" >> "$HOME/.cache/devremote/devremote.log"; ` +
    `${line(here.prepare?.length ? ["bash", "-c", [...here.prepare, here.cmd].map(line).join(" && ")] : here.cmd)}; else exit "$rc"; fi`;
  // First copy to the node measured 180 s, then install and build: 310 s in all on 06/12.
  return { ...local, cmd: ["bash", "-c", script], prepare: [], readyTimeoutMs: Math.max(local.readyTimeoutMs ?? 0, PREVIEW_ON_NODE_READY_MS) };
}

/**
 * `bun run <script>` stays alive beside the script for as long as the server does: on this machine a script
 * that only runs one file (`bun run some/file.ts`, no flags, no shell) is spawned as that file.
 */
function withoutLauncher(command: PreviewCommand, worktreePath: string): PreviewCommand {
  const [bin, verb, script] = command.cmd;
  if (command.cmd.length !== 3 || verb !== "run" || !/(^|\/)bun$/.test(bin!)) return command;
  try {
    const pkg = JSON.parse(readFileSync(join(worktreePath, "package.json"), "utf-8")) as PackageJson;
    const m = pkg.scripts?.[script!]?.trim().match(/^bun(?:\s+run)?\s+([\w./-]+\.(?:ts|tsx|js|mjs))$/);
    return m ? { ...command, cmd: [bin!, m[1]!] } : command;
  } catch { return command; }
}

function resolveLocalPreviewCommand(
  worktreePath: string,
  env: Record<string, string | undefined>,
): PreviewCommand | null {
  const deepLinkPath = env.TOPICS_PREVIEW_PATH?.trim() || "/";
  const override = env.TOPICS_PREVIEW_CMD?.trim();
  if (override) return { cmd: override.split(/\s+/), deepLinkPath };
  try {
    const pkgPath = join(worktreePath, "package.json");
    if (!existsSync(pkgPath)) return null;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as PackageJson;
    const scripts = pkg?.scripts ?? {};
    const script = PREVIEW_SCRIPT_CANDIDATES.find((s) => typeof scripts[s] === "string" && scripts[s].trim());
    if (!script) return null;
    // A worktree is born WITHOUT node_modules: running `dev` there died in
    // "command not found" and the wait recorded it as slowness. Install first,
    // with the manager the lockfile declares, but only when the package declares
    // dependencies: a script-only package.json has nothing to install, and a
    // frozen install without a lockfile fails.
    const declaresDeps = Object.keys(pkg?.dependencies ?? {}).length + Object.keys(pkg?.devDependencies ?? {}).length > 0;
    const prepare: string[][] = [];
    if (declaresDeps && !existsSync(join(worktreePath, "node_modules")) && !missingPackageManager(worktreePath)) {
      prepare.push(installArgv(worktreePath));
    }
    const contract = script === "preview:worktree";
    return {
      cmd: runScriptArgv(worktreePath, [script]),
      deepLinkPath,
      prepare,
      readyTimeoutMs: contract ? PREVIEW_CONTRACT_READY_MS : undefined,
      // The contract script may write the page to show (see PreviewCommand.deepLinkFile).
      deepLinkFile: contract ? join(tmpdir(), "topics-preview-{port}.deeplink") : undefined,
    };
  } catch { return null; }
}
