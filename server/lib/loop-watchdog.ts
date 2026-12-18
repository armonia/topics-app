/**
 * Watchdog for a stuck server loop. It runs OUTSIDE the server (a launchd job
 * ticking every minute), because a stopped event loop cannot notice that it is
 * stopped, and it answers nothing, not even a clean restart.
 *
 * Sequence when `/__daemon/healthz` stays silent for `muteAfterMs`:
 *   1. a `sample` of the process, once per episode (the proof of the cause);
 *   2. a clean restart, POST /__daemon/restart-when-idle;
 *   3. no answer within `restartTimeoutMs`: the supervisor's forced restart;
 *   4. still mute: SIGKILL to the old pid only.
 * At most one restart per `cooldownMs`. Any HTTP answer, a 401 included, means
 * "alive": the question is whether the loop turns, not whether the server is well.
 * A gap between two ticks above `gapResetMs` (sleeping Mac, unloaded job) resets
 * the count: the silence of someone who was asleep is not a mute server.
 */

export interface WatchdogState {
  lastCheck?: number;
  streakStart?: number;
  lastRestart?: number;
  restartedInStreak?: boolean;
  sample?: string;
  cooldownLogged?: boolean;
}

export interface WatchdogDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** HTTP status when the server answered with anything, or null plus a reason. */
  request: (method: "GET" | "POST", path: string, timeoutMs: number) => Promise<{ status: number | null; info: string }>;
  serverPid: () => number;
  pidAlive: (pid: number) => boolean;
  kill9: (pid: number) => void;
  /** Takes the frames of the stuck process, returns the path of the report. */
  takeSample: (pid: number) => Promise<string | null>;
  /** The supervisor's forced restart; returns the exit code. */
  forceRestart: () => Promise<number>;
  /** Called once the server is back after a restart we caused. */
  alert: (sample: string | undefined) => Promise<void>;
  loadState: () => WatchdogState;
  saveState: (st: WatchdogState) => void;
  log: (line: string) => void;
}

export interface WatchdogConfig {
  muteAfterMs: number;
  gapResetMs: number;
  cooldownMs: number;
  healthTimeoutMs: number;
  restartTimeoutMs: number;
  afterKickWaitMs: number;
  afterKillWaitMs: number;
  pollMs: number;
}

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  muteAfterMs: 5 * 60_000,
  gapResetMs: 3 * 60_000,
  cooldownMs: 30 * 60_000,
  healthTimeoutMs: 10_000,
  restartTimeoutMs: 120_000,
  afterKickWaitMs: 90_000,
  afterKillWaitMs: 60_000,
  pollMs: 5_000,
};

async function waitAlive(cfg: WatchdogConfig, deps: WatchdogDeps, ms: number): Promise<boolean> {
  const end = deps.now() + ms;
  for (;;) {
    if ((await deps.request("GET", "/__daemon/healthz", cfg.healthTimeoutMs)).status !== null) return true;
    if (deps.now() >= end) return false;
    await deps.sleep(cfg.pollMs);
  }
}

async function recover(cfg: WatchdogConfig, deps: WatchdogDeps, st: WatchdogState, pid: number): Promise<void> {
  st.lastRestart = deps.now();
  st.restartedInStreak = true;
  deps.saveState(st);
  const clean = await deps.request("POST", "/__daemon/restart-when-idle", cfg.restartTimeoutMs);
  if (clean.status !== null) {
    deps.log(`clean restart requested: answer ${clean.status} (${clean.info})`);
    return;
  }
  deps.log(`clean restart unanswered in ${cfg.restartTimeoutMs / 1000} s (${clean.info}): forced restart`);
  deps.log(`forced restart: exit ${await deps.forceRestart()}`);
  if (await waitAlive(cfg, deps, cfg.afterKickWaitMs)) {
    deps.log("server listening again after the forced restart");
    return;
  }
  if (pid && deps.pidAlive(pid)) {
    deps.kill9(pid);
    deps.log(`old process ${pid} still alive and mute after the forced restart: SIGKILL`);
    deps.log((await waitAlive(cfg, deps, cfg.afterKillWaitMs)) ? "server listening again" : "still mute after SIGKILL: read the sample");
  } else {
    deps.log("still mute after the forced restart, old pid already gone: read the sample");
  }
}

/** One tick. Returns the exit code: 0 alive or still within the grace, 1 only for `dryRun` on a mute server. */
export async function watchdogTick(cfg: WatchdogConfig, deps: WatchdogDeps, dryRun = false): Promise<number> {
  const st = deps.loadState();
  const now = deps.now();
  const { status, info } = await deps.request("GET", "/__daemon/healthz", cfg.healthTimeoutMs);

  if (status !== null) {
    if (dryRun) {
      deps.log(`alive: healthz ${status} in ${info}`);
      return 0;
    }
    if (st.streakStart) {
      deps.log(`back alive after ${Math.round((now - st.streakStart) / 60_000)} min mute (healthz ${status})`);
      if (st.restartedInStreak) await deps.alert(st.sample);
    }
    deps.saveState({ lastCheck: now, ...(st.lastRestart ? { lastRestart: st.lastRestart } : {}) });
    return 0;
  }

  let cur: WatchdogState = st;
  const gap = now - (st.lastCheck ?? 0);
  if (!st.streakStart || gap > cfg.gapResetMs) {
    if (st.streakStart && !dryRun) deps.log(`gap of ${Math.round(gap / 60_000)} min between two ticks: count reset`);
    cur = { ...(st.lastRestart ? { lastRestart: st.lastRestart } : {}), streakStart: now };
  }
  cur.lastCheck = now;
  const muted = now - (cur.streakStart ?? now);
  const pid = deps.serverPid();

  if (dryRun) {
    deps.log(`mute for ${Math.round(muted / 60_000)} min (${info}), pid ${pid || "?"}`);
    return 1;
  }
  deps.log(`no answer for ${Math.round(muted / 60_000)} min (${info}), pid ${pid || "?"}`);
  if (muted < cfg.muteAfterMs) {
    deps.saveState(cur);
    return 0;
  }
  if (!cur.sample && pid) {
    cur.sample = (await deps.takeSample(pid)) ?? undefined;
    deps.log(`sample of pid ${pid}: ${cur.sample ?? "not taken"}`);
    deps.saveState(cur);
  }
  const since = now - (cur.lastRestart ?? 0);
  if (since < cfg.cooldownMs) {
    if (!cur.cooldownLogged) {
      deps.log(`restart skipped: the last one is ${Math.round(since / 60_000)} min ago, the cap is one every ${cfg.cooldownMs / 60_000}`);
      cur.cooldownLogged = true;
    }
    deps.saveState(cur);
    return 0;
  }
  await recover(cfg, deps, cur, pid);
  cur.cooldownLogged = false;
  deps.saveState(cur);
  return 0;
}
