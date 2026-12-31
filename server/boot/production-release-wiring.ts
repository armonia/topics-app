/**
 * Wires the release after a land (`services/production-release.ts`) to this process: the hook the
 * land calls, and the half that finishes a release when the restarted server boots.
 */
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { getAppSettings } from "../services/app-settings";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { aiBridgeEnabled } from "../providers/claude-code";
import { nativeDetachedEnabled } from "../providers/native/detached-turn";
import { spawnCapped } from "../services/ci-evidence";
import { acquireHeavySlotForCommand } from "../services/heavy-slot-default";
import { finishPendingRelease, releaseToProduction, type ReleaseDeps } from "../services/production-release";
import { late } from "./late";
import type { AfterRelay } from "./scope";

type PublishFn = (staging: string, publicDir: string) => { broken: string | null };

async function realPublish(): Promise<PublishFn> {
  // Lives in scripts/ (the build's own publisher); loaded on demand so the server graph does not carry it.
  const mod = await import("../../scripts/build-client-publish");
  return (staging, publicDir) => mod.publishBundle(staging, publicDir);
}

export async function bootProductionRelease(scope: Pick<AfterRelay, "BOOT_COMMIT" | "whatIsStillWorking" | "waitForDispatcherQuiescent">): Promise<void> {
  const { BOOT_COMMIT, whatIsStillWorking, waitForDispatcherQuiescent } = scope;
  const workDir = join(topicsHome(), "release");
  const log = (line: string): void => console.log(line);

  const deps: ReleaseDeps = {
    run: async (argv, cwd, capMs) => {
      // The build of Topics itself waits its turn like any heavy command of the machine (fails open).
      const lease = argv.some((a) => a.endsWith("build-client.ts"))
        ? await acquireHeavySlotForCommand({ label: "release build", maxWaitMs: 30 * 60_000 })
        : null;
      try {
        const r = await spawnCapped(argv, cwd, capMs);
        return { code: r.code, stdout: r.out, stderr: r.err };
      } finally { lease?.release(); }
    },
    bootCommit: BOOT_COMMIT,
    reading: async () => {
      const w = await whatIsStillWorking();
      return { working: w.working, unrecoverable: w.cards + w.unadoptable, lossless: aiBridgeEnabled() && nativeDetachedEnabled() };
    },
    requestRestart: () => {
      // Same door as `POST /__daemon/restart-when-idle?zeroTurns=1`: a working chat defers like a card.
      late.restartAtZeroTurns = true;
      void waitForDispatcherQuiescent("production-release").then(() => { process.kill(process.pid, "SIGTERM"); });
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log,
    workDir,
    linkModules: (checkout, tree) => {
      for (const rel of ["node_modules", join("client", "node_modules")]) {
        if (existsSync(join(checkout, rel)) && !existsSync(join(tree, rel))) symlinkSync(join(checkout, rel), join(tree, rel), "dir");
      }
    },
  };

  let running = false;
  late.releaseToProduction = async (repoPath, landed) => {
    const checkout = getAppSettings().productionCheckout;
    if (!checkout || running) return;
    running = true;
    let commit = landed;
    try {
      // The marker is compared with the booted commit, which is a full sha.
      const full = await deps.run(["git", "rev-parse", `${landed}^{commit}`], repoPath);
      if (full.code === 0 && full.stdout.trim()) commit = full.stdout.trim();
      const publish = await realPublish();
      const out = await releaseToProduction({ checkout, commit, publish }, deps);
      log(`[release] ${commit.slice(0, 8)}: ${out.status}${"reason" in out ? ` (${out.reason})` : ""}`);
    } catch (err) {
      log(`[release] ${commit.slice(0, 8)}: failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };

  try {
    const res = finishPendingRelease({ workDir, bootCommit: BOOT_COMMIT, log }, await realPublish());
    if (res.status === "broken") log(`[release] bundle left incomplete: ${res.reason}`);
  } catch (err) {
    log(`[release] could not finish the pending release: ${String(err)}`);
  }
}
