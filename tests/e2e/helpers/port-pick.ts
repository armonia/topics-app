/**
 * A free port for the test server, chosen per run, never the fixed 13334 when
 * somebody else already holds it.
 *
 * THE DEFECT. Two e2e-driving jobs on the same server (the gates job's
 * budgets, a local shard run, another runner of the permanent node) both took
 * the literal 13334. The second server answered `[Daemon] port 13334 is already
 * served by another Topics daemon` and the first lost its server mid-run:
 * "IL SERVER DI TEST È MORTO A METÀ RUN … rossi FINTI", about 30 minutes of
 * the merge queue each time (20/12).
 *
 * THE CURE. Not a lock that serialises the jobs: a port of the run's own. When
 * nothing is said (no `E2E_PORT`, not a dispatch worktree) the run prefers the
 * historical 13334 and keeps it only if it, and the three ports derived from
 * it (`tunnelPortFor`, `hubPortFor`, `providerApiPortFor`), are free right now.
 * Otherwise it walks a window of its own, starting at a point derived from the
 * run, and takes the first slot whose four ports are free. The result is
 * written back to `E2E_PORT` by `test-server.ts`, so Playwright's workers and
 * every child process read the same number.
 *
 * The window sits above the dispatch-worktree one (13500-13899) and above the
 * CI bands (13910+, with their +1000..+3000 neighbours up to ~17100): the four
 * ports of a slot (+0, +1000, +2000, +3000) land on 18000-21399, clear of both
 * and below the ephemeral range.
 *
 * Pure where it can be (the choice takes `isFree` as an argument) so a unit
 * test can occupy a port and watch the run move.
 */

import { spawnSync } from "child_process";

export const PICK_WINDOW_BASE = 18000;
export const PICK_WINDOW_SPAN = 400;

/** Offsets of the ports a server derives from its main one: tunnel, hub, provider API. */
export const DERIVED_PORT_OFFSETS = [1000, 2000, 3000] as const;

/** Every port a server on `port` will use. */
export function portsOf(port: number): number[] {
  return [port, ...DERIVED_PORT_OFFSETS.map((o) => port + o)];
}

function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * The order in which a run tries ports: the preferred one, then the whole
 * window, starting from a point derived from `seed` so two runs that both
 * found 13334 busy do not walk the window in step.
 */
export function candidatePorts(preferred: number, seed: string): number[] {
  const start = hash32(seed) % PICK_WINDOW_SPAN;
  const window = Array.from({ length: PICK_WINDOW_SPAN }, (_, i) => PICK_WINDOW_BASE + ((start + i) % PICK_WINDOW_SPAN));
  return [preferred, ...window.filter((p) => p !== preferred)];
}

export interface PortChoice {
  port: number;
  /** `preferred` when the historical port was free, `moved` when it was not. */
  how: "preferred" | "moved";
}

/**
 * The first candidate whose every port is free. Throws when the whole window is
 * taken, which is a machine in trouble worth saying out loud, not a port to guess.
 */
export function pickE2EPort(opts: { preferred: number; seed: string; isFree: (port: number) => boolean }): PortChoice {
  for (const port of candidatePorts(opts.preferred, opts.seed)) {
    if (portsOf(port).every(opts.isFree)) return { port, how: port === opts.preferred ? "preferred" : "moved" };
  }
  throw new Error(
    `no free e2e port: ${opts.preferred} and every slot of ${PICK_WINDOW_BASE}-${PICK_WINDOW_BASE + PICK_WINDOW_SPAN - 1} are taken. ` +
      `Stop the leftover test servers or pass E2E_PORT=<port>.`,
  );
}

// IPv4 wildcard first: it fails on a listener of any address family that
// covers IPv4. Then the IPv6 wildcard, where only "address in use" counts as
// busy: a host without IPv6 (a container, a CI image) fails that bind with
// another error, or with none at all under bun, and must not look all-taken.
const PROBE_SCRIPT = `
const net = require("net");
const port = Number(process.argv[1]);
const bind = (host, done) => {
  const s = net.createServer();
  s.once("error", (e) => done(e || new Error("bind failed")));
  s.listen(port, host, () => s.close(() => done(null)));
};
bind("0.0.0.0", (e4) => {
  if (e4) process.exit(1);
  bind("::", (e6) => process.exit(e6 && e6.code === "EADDRINUSE" ? 1 : 0));
});
`;

/**
 * Whether `port` can be bound right now, asked to a child process because the
 * config is evaluated synchronously (a module-level constant) and a listen is
 * not. Wildcard bind: it fails on a listener of any address, which is what the
 * server's own bind would hit. A probe that cannot run counts as not free:
 * a wrong "free" is the failure this module exists to prevent.
 */
export function portIsFreeNow(port: number): boolean {
  const r = spawnSync(process.execPath, ["-e", PROBE_SCRIPT, String(port)], { stdio: "ignore", timeout: 5_000 });
  return r.status === 0;
}
