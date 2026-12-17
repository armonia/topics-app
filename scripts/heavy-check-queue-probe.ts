/**
 * Proof that a heavy pre-review check starts on the remote queue and that no
 * heavy process is born on this machine.
 *
 * `bun run scripts/heavy-check-queue-probe.ts` runs the real `runReviewChecks`
 * twice on a temporary directory with the check `bun run test:unit`:
 *  1. with a queue command configured (a stub standing in for the remote
 *     runner: it records the command it was handed and holds for 3 s);
 *  2. the control, with no queue, stopped after 3 s.
 * During each run it lists this probe's descendant processes every 100 ms and
 * prints which executables were seen. Expected: run 1 never shows a `bun`
 * descendant, run 2 does. Exit 0 only when both hold.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReviewChecks } from "../server/services/review-checks";
import { createHeavyCheckQueue } from "../server/services/heavy-check-queue";

const CHECK = { name: "unit", cmd: "bun run test:unit" };

function descendants(root: number): { pid: number; comm: string }[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  const rows = out.trim().split("\n").map((l) => l.trim().split(/\s+/)).map(([pid, ppid, comm]) => ({ pid: Number(pid), ppid: Number(ppid), comm: comm ?? "" }));
  const kids = new Map<number, typeof rows>();
  for (const r of rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const found: { pid: number; comm: string }[] = [];
  const walk = (pid: number) => { for (const k of kids.get(pid) ?? []) { found.push({ pid: k.pid, comm: k.comm }); walk(k.pid); } };
  walk(root);
  return found.filter((p) => p.comm !== "ps");
}

async function watch(run: () => Promise<unknown>): Promise<Set<string>> {
  const seen = new Set<string>();
  let done = false;
  const poller = (async () => {
    while (!done) {
      for (const p of descendants(process.pid)) seen.add(p.comm);
      await Bun.sleep(100);
    }
  })();
  await run().catch(() => {});
  done = true;
  await poller;
  return seen;
}

const cwd = mkdtempSync(join(tmpdir(), "heavy-check-queue-probe-"));
writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "probe", scripts: { "test:unit": "sleep 30" } }));
try {
  const before = descendants(process.pid).map((p) => p.comm);
  const remote = createHeavyCheckQueue({ config: () => ({ command: "printf '%s' {cmd} > queued.txt; sleep 3", lightMaxMB: 512, lightMaxMs: 60_000 }) });
  const remoteSeen = await watch(() => runReviewChecks([CHECK], { cwd, checkQueue: remote, missingInstallRoots: () => [] }));
  const queued = readFileSync(join(cwd, "queued.txt"), "utf8");

  const local = createHeavyCheckQueue({ config: () => ({ command: "", lightMaxMB: 512, lightMaxMs: 60_000 }) });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 3_000);
  const localSeen = await watch(() => runReviewChecks([CHECK], { cwd, checkQueue: local, missingInstallRoots: () => [], signal: stop.signal }));

  const ok = !remoteSeen.has("bun") && localSeen.has("bun") && queued === CHECK.cmd;
  console.log(JSON.stringify({ before, remoteQueueRun: { seen: [...remoteSeen], queuedCommand: queued }, controlLocalRun: { seen: [...localSeen] }, ok }, null, 2));
  process.exitCode = ok ? 0 : 1;
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
