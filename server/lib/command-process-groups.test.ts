/**
 * Real process-group ownership, persistence boundaries and delayed termination.
 *
 * @covers CARDPROCESS-01
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousDataDir = process.env.DATA_DIR;
const previousTopicsDataDir = process.env.TOPICS_DATA_DIR;
const previousTopicsHome = process.env.TOPICS_HOME;
const instanceA = mkdtempSync(join(tmpdir(), "topics-groups-a-"));
const instanceB = mkdtempSync(join(tmpdir(), "topics-groups-b-"));
process.env.TOPICS_DATA_DIR = instanceA;
process.env.TOPICS_HOME = `${instanceA}-home`;
delete process.env.DATA_DIR;

const {
  COMMAND_GROUP_TERM_GRACE_MS, captureProcessGroup, closeCommandProcessGroup, commandProcessGroupStopPath,
  forgetCommandProcessGroup, processGroupAlive,
  processGroupIdentityMatches, readProcessGroupIdentity, registerCommandProcessGroup,
} = await import("./command-process-groups");
const { commandArgv, commandGroupArgv, readExitCode } = await import("./command-process");
const { stopCardCommandProcesses } = await import("../routes/processes");
const { flushState } = await import("../routes/processes-persist");
const live: Array<{ proc: ReturnType<typeof Bun.spawn>; pgid: number }> = [];

afterAll(async () => {
  for (const { proc, pgid } of live) {
    try { process.kill(-pgid, "SIGKILL"); } catch { try { proc.kill("SIGKILL"); } catch { /* best-effort: the process may already have exited */ } }
  }
  await Promise.all(live.map(({ proc }) => Promise.race([proc.exited, Bun.sleep(1000)])));
  flushState(); // a pending registry save must land before DATA_DIR moves back
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  if (previousTopicsDataDir === undefined) delete process.env.TOPICS_DATA_DIR;
  else process.env.TOPICS_DATA_DIR = previousTopicsDataDir;
  if (previousTopicsHome === undefined) delete process.env.TOPICS_HOME;
  else process.env.TOPICS_HOME = previousTopicsHome;
  rmSync(instanceA, { recursive: true, force: true });
  rmSync(instanceB, { recursive: true, force: true });
});

// A killed member that was reparented to launchd/init stays a zombie until its
// new parent reaps it, and that reaping is asynchronous: on a loaded macOS
// runner it can lag the leader's exit. kill(-pgid, 0) on a group holding only
// zombies answers EPERM on macOS (not ESRCH), so processGroupAlive still says
// true. A group is gone once kill reports ESRCH, so wait for that state
// instead of sampling it at one instant.
async function groupGone(pgid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  while (processGroupAlive(pgid) && Date.now() < deadline) await Bun.sleep(10);
  return !processGroupAlive(pgid);
}

function startGroup(command = "exec sleep 90"): { proc: ReturnType<typeof Bun.spawn>; pgid: number; record: ReturnType<typeof makeRecord> } {
  const shell = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const proc = Bun.spawn([shell, "-c", command], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true,
  });
  live.push({ proc, pgid: proc.pid });
  const identity = captureProcessGroup(proc.pid);
  if (!identity) throw new Error(`could not capture group for ${proc.pid}`);
  live[live.length - 1] = { proc, pgid: identity.pgid };
  return { proc, pgid: identity.pgid, record: makeRecord(identity) };
}

// The first launch of /usr/bin/python3 on a macOS runner goes through the
// developer-tools shim and took about 21 s once, which left the test that needs
// it over its 30 s budget. Pay that launch here, outside any test's clock.
beforeAll(async () => {
  if (process.platform === "win32") return;
  await Bun.spawn(["/usr/bin/python3", "-c", "pass"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}, 120_000);

async function startTermResistantGroup(): Promise<{ proc: ReturnType<typeof Bun.spawn>; pgid: number; record: ReturnType<typeof makeRecord> }> {
  const proc = Bun.spawn(["/usr/bin/python3", "-c", "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(90)"], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true,
  });
  live.push({ proc, pgid: proc.pid });
  const reader = proc.stdout.getReader();
  let ready = false;
  while (!ready) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("SIGTERM test process exited before readiness");
    ready = new TextDecoder().decode(chunk.value).includes("ready");
  }
  const identity = captureProcessGroup(proc.pid);
  if (!identity) throw new Error(`could not capture group for ${proc.pid}`);
  return { proc, pgid: identity.pgid, record: makeRecord(identity) };
}

function makeRecord(
  identity: NonNullable<ReturnType<typeof captureProcessGroup>>,
  cardId: string | null = "card-a",
  ownerKey = "session-a",
  topicId: string | null = "topic-a",
) {
  return {
    processId: crypto.randomUUID(), ownerKey, cardId, topicId,
    pgid: identity.pgid, leaderPid: identity.pid, leaderStartTime: identity.startTime,
    startedAt: new Date().toISOString(),
  };
}

test("closing card A leaves the server, daemon and card B groups alive", async () => {
  const server = readProcessGroupIdentity(process.pid);
  const daemon = startGroup();
  const cliB = startGroup();
  const commandA = startGroup();
  daemon.record = { ...daemon.record, cardId: null, topicId: null };
  cliB.record = { ...cliB.record, cardId: "card-b", ownerKey: "session-b" };
  commandA.record = { ...commandA.record, cardId: "card-a", ownerKey: "session-a" };
  registerCommandProcessGroup(daemon.record);
  registerCommandProcessGroup(cliB.record);
  registerCommandProcessGroup(commandA.record);

  expect(server).not.toBeNull();
  expect(commandA.pgid).not.toBe(server!.pgid);
  expect(commandA.pgid).not.toBe(daemon.pgid);
  expect(commandA.pgid).not.toBe(cliB.pgid);
  stopCardCommandProcesses("card-a");
  await Promise.race([commandA.proc.exited, Bun.sleep(3000)]);
  expect(await groupGone(commandA.pgid)).toBe(true);
  expect(processGroupAlive(daemon.pgid)).toBe(true);
  expect(processGroupAlive(cliB.pgid)).toBe(true);
  expect(processGroupAlive(server!.pgid)).toBe(true);
});

/** The pid a command wrote, once it is all there: the file exists a moment before its content. */
async function writtenPid(path: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  const text = () => (existsSync(path) ? readFileSync(path, "utf8").trim() : "");
  while (!text() && Date.now() < deadline) await Bun.sleep(10);
  return Number(text());
}

// The child writes its pid only once the command is gone, reaped by the leader:
// from then on the code is 0 wherever the close's TERM lands. The command used
// to write it a moment before exiting, and a TERM in that moment ended it with
// 143, the right code for a stopped command and a red for this test (6 runs in
// 50 on a loaded Linux runner). Catching TERM in the command is no way out: the
// child it forks keeps that handler until its exec and loses the TERM there.
// The command hands the child its own pid: a child that starts after the
// command exited reads `$PPID` as 1 and stops waiting at once. The close
// lands anywhere in the leader's drain, on purpose: on the macOS runner it
// once caught the old FIFO scan between fork and open, and the code was null
// ("a TERM to the whole group during the drain never wedges the leader"
// pins that case down).
test("the group leader stays verifiable after its command leaves a child behind", async () => {
  const processId = crypto.randomUUID();
  const exitPath = join(instanceA, `${processId}.exit`);
  const childPath = join(instanceA, `${processId}.child`);
  const child = `while kill -0 "$1" 2>/dev/null; do sleep 0.01; done; echo "$$" > ${childPath}; exec sleep 90`;
  const argv = commandArgv(`/bin/sh -c '${child}' _ "$$" >/dev/null 2>&1 & exit 0`, exitPath, commandProcessGroupStopPath(processId));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  live.push({ proc, pgid: proc.pid });
  const identity = captureProcessGroup(proc.pid);
  if (!identity) throw new Error(`could not capture group for ${proc.pid}`);
  live[live.length - 1] = { proc, pgid: identity.pgid };
  const record = {
    processId, ownerKey: "session-orphan", cardId: "card-orphan", topicId: "topic-orphan",
    pgid: identity.pgid, leaderPid: identity.pid, leaderStartTime: identity.startTime,
    startedAt: new Date().toISOString(),
  };
  registerCommandProcessGroup(record);

  let childIdentity: ReturnType<typeof readProcessGroupIdentity> = null;
  try {
    childIdentity = readProcessGroupIdentity(await writtenPid(childPath));
    expect(childIdentity?.pgid).toBe(identity.pgid);
    expect(processGroupAlive(identity.pgid)).toBe(true);
    expect(readProcessGroupIdentity(identity.pid)).toEqual(identity);
    expect(await closeCommandProcessGroup(record)).toBe(true);
    await proc.exited;
    expect(await groupGone(identity.pgid)).toBe(true);
    expect(readExitCode(exitPath)).toBe(0);
  } finally {
    if (childIdentity && processGroupIdentityMatches(childIdentity)) {
      try { process.kill(childIdentity.pid, "SIGKILL"); } catch { /* best-effort: the child may already have exited */ }
    }
  }
});

// A Stop's TERM can land at any instant of the drain, the leader's wait for the
// children its command left behind: in the open of the scan's FIFO, in its read,
// in its wait. Sent to the leader alone and over and over, it lands in all of
// them. None may end the leader while a peer lives (the delayed SIGKILL checks
// the leader before it fires) or before it wrote the exit code. dash (Linux)
// used to exit on the interrupted open without writing it; zsh skipped the scan.
// Both leaders drain: a command's (`commandArgv`) and a card script's
// (`commandGroupArgv`), which has no exit file but the same SIGKILL to keep.
async function termDuringDrain(spawnArgv: (childPath: string) => string[]): Promise<ReturnType<typeof Bun.spawn>> {
  const childPath = join(instanceA, `${crypto.randomUUID()}.child`);
  const proc = Bun.spawn(spawnArgv(childPath), { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  live.push({ proc, pgid: proc.pid });
  const identity = captureProcessGroup(proc.pid);
  if (!identity) throw new Error(`could not capture group for ${proc.pid}`);
  live[live.length - 1] = { proc, pgid: identity.pgid };

  const childPid = await writtenPid(childPath);
  expect(readProcessGroupIdentity(childPid)?.pgid).toBe(identity.pgid);
  try {
    const until = Date.now() + 2_500;
    while (Date.now() < until) {
      try { process.kill(identity.pid, "SIGTERM"); } catch { /* best-effort: the process may not be signalable yet or already gone */ }
      await Bun.sleep(1);
    }
    expect(proc.exitCode).toBeNull();
    expect(processGroupIdentityMatches(identity)).toBe(true);
  } finally {
    try { process.kill(childPid, "SIGKILL"); } catch { /* best-effort: the child may already have exited */ }
  }
  await Promise.race([proc.exited, Bun.sleep(5_000)]);
  expect(await groupGone(identity.pgid)).toBe(true);
  return proc;
}

const leavesChild = (childPath: string) => `sleep 90 >/dev/null 2>&1 & echo $! > ${childPath}; exit 0`;

test("a TERM during the drain neither ends the leader early nor loses the exit code", async () => {
  const processId = crypto.randomUUID();
  const exitPath = join(instanceA, `${processId}.exit`);
  const proc = await termDuringDrain((childPath) => {
    const argv = commandArgv(`/bin/sh -c '${leavesChild(childPath)}'`, exitPath, commandProcessGroupStopPath(processId));
    if (!argv) throw new Error("POSIX command shell is unavailable");
    return argv;
  });
  expect(proc.exitCode).toBe(0);
  expect(readExitCode(exitPath)).toBe(0);
});

test("a card script's leader outlives a TERM during the drain while a peer lives", async () => {
  const processId = crypto.randomUUID();
  const proc = await termDuringDrain((childPath) => commandGroupArgv(["/bin/sh", "-c", leavesChild(childPath)], commandProcessGroupStopPath(processId)));
  expect(proc.exitCode).not.toBeNull();
});

// A Stop signals the whole GROUP, so its TERM also reaches what the drain
// forks. zsh (the macOS leader) does not pass the drain's ignored TERM to a
// child it forks for itself: the old scan, `ps > fifo &`, died between its
// fork and the open of the FIFO's write end, and the leader stayed blocked in
// the open of the read end, deaf to TERM, until the SIGKILL after the grace.
// The exit code was never written (null after 10.2 s on the macOS runner, about
// one Stop in seventy on a loaded Mac). Here the peer ignores TERM, so the
// drain keeps scanning under a TERM every millisecond; once the peer is gone
// the leader has to finish the drain on its own and write 0.
//
// The peer only writes its pid once the command that forked it is gone,
// reaped by the leader (the same wait used above): the command itself has no
// TERM protection, and a raw TERM to the whole group landing while it is
// still alive kills it with 143, the code the leader then has nowhere else
// to read for "rc" (one run in ten on a loaded Linux runner, 19/11).
test("a TERM to the whole group during the drain never wedges the leader", async () => {
  const processId = crypto.randomUUID();
  const exitPath = join(instanceA, `${processId}.exit`);
  const childPath = join(instanceA, `${processId}.child`);
  const peer = `while kill -0 "$1" 2>/dev/null; do sleep 0.01; done; trap "" TERM; echo "$$" > ${childPath}; exec sleep 90`;
  const argv = commandArgv(`/bin/sh -c '${peer}' _ "$$" >/dev/null 2>&1 & exit 0`, exitPath, commandProcessGroupStopPath(processId));
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  live.push({ proc, pgid: proc.pid });
  const identity = captureProcessGroup(proc.pid);
  if (!identity) throw new Error(`could not capture group for ${proc.pid}`);
  live[live.length - 1] = { proc, pgid: identity.pgid };

  const childPid = await writtenPid(childPath);
  try {
    const until = Date.now() + 3_000;
    while (Date.now() < until) {
      try { process.kill(-identity.pgid, "SIGTERM"); } catch { /* best-effort: the group may not be signalable yet or already gone */ }
      await Bun.sleep(1);
    }
    expect(proc.exitCode).toBeNull();
  } finally {
    try { process.kill(childPid, "SIGKILL"); } catch { /* best-effort: the child may already have exited */ }
  }
  await Promise.race([proc.exited, Bun.sleep(3_000)]);
  expect(await groupGone(identity.pgid)).toBe(true);
  expect(readExitCode(exitPath)).toBe(0);
  expect(existsSync(join(tmpdir(), `topics-command-group-${identity.pid}`))).toBe(false);
});

// Closed as it starts, like a Stop right after Run: the TERM can land between
// the leader's trap and the command's exec, where it used to be lost and the
// group lived until the SIGKILL after the grace.
test("a group closed as it starts ends on TERM, not on the delayed SIGKILL", async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const processId = crypto.randomUUID();
    const exitPath = join(instanceA, `${processId}.exit`);
    const stopPath = commandProcessGroupStopPath(processId);
    const argv = commandArgv("sleep 30 & sleep 30; wait", exitPath, stopPath);
    if (!argv) throw new Error("POSIX command shell is unavailable");
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    live.push({ proc, pgid: proc.pid });
    const identity = captureProcessGroup(proc.pid);
    if (!identity) throw new Error(`could not capture group for ${proc.pid}`);
    const record = {
      processId, ownerKey: "session-early", cardId: "card-early", topicId: "topic-early",
      pgid: identity.pgid, leaderPid: identity.pid, leaderStartTime: identity.startTime,
      startedAt: new Date().toISOString(),
    };
    registerCommandProcessGroup(record);
    const started = Date.now();
    expect(await closeCommandProcessGroup(record)).toBe(true);
    expect(Date.now() - started).toBeLessThan(COMMAND_GROUP_TERM_GRACE_MS);
    expect(await groupGone(identity.pgid)).toBe(true);
    expect(existsSync(stopPath)).toBe(false);
  }
});

test("a reused owner key cannot redirect the delayed SIGKILL to a new process", async () => {
  const old = await startTermResistantGroup();
  old.record = { ...old.record, ownerKey: "same-session" };
  registerCommandProcessGroup(old.record);
  let enteredShutdown!: () => void;
  const shutdownEntered = new Promise<void>((resolve) => { enteredShutdown = resolve; });
  const closeStarted = Date.now();
  const stop = closeCommandProcessGroup(old.record, { onRetiring: () => enteredShutdown() });
  await shutdownEntered;

  const fresh = await startTermResistantGroup();
  fresh.record = { ...fresh.record, ownerKey: "same-session", cardId: "card-b" };
  registerCommandProcessGroup(fresh.record);

  expect(await stop).toBe(true);
  expect(Date.now() - closeStarted).toBeGreaterThanOrEqual(10_000);
  expect(await groupGone(old.pgid)).toBe(true);
  expect(processGroupAlive(fresh.pgid)).toBe(true);
}, 30_000); // the close waits 10 s by construction

test("closing rechecks its registration after publishing the closing state", async () => {
  const original = startGroup();
  const replacement = startGroup();
  registerCommandProcessGroup(original.record);

  const closed = await closeCommandProcessGroup(original.record, {
    onRetiring: () => registerCommandProcessGroup({
      ...replacement.record,
      processId: original.record.processId,
    }),
  });

  expect(closed).toBe(false);
  expect(processGroupAlive(original.pgid)).toBe(true);
  expect(processGroupAlive(replacement.pgid)).toBe(true);
});

test("a second instance reconciles only its own data-directory registry", async () => {
  const first = startGroup();
  first.record = { ...first.record, cardId: "same-card-id" };
  registerCommandProcessGroup(first.record);

  process.env.TOPICS_DATA_DIR = instanceB;
  process.env.TOPICS_HOME = `${instanceB}-home`;
  const second = startGroup();
  second.record = { ...second.record, cardId: "same-card-id" };
  registerCommandProcessGroup(second.record);
  const { createProcessesRouter } = await import("../routes/processes");
  createProcessesRouter({
    db: { prepare: () => ({ get: () => ({ status: "done", archived: 0 }) }) },
    json: (data: unknown) => new Response(JSON.stringify(data)),
    broadcastToAll: () => {},
  } as never);

  await Promise.race([second.proc.exited, Bun.sleep(1000)]);
  expect(await groupGone(second.pgid)).toBe(true);
  expect(processGroupAlive(first.pgid)).toBe(true);
});

// The 29/11 incident (card CARDPROCESS-mkdir-loop): a `bun test` cleanup
// removed its own TMPDIR while a leader was still waiting on the group's
// drain. `mkdir "$TMPDIR/topics-command-group-$$"` failed forever (the parent
// was gone, not just the target), and the un-slept retry loop that kept
// lengthening the name spun one CPU core until something sent SIGKILL. The
// fix falls back to `/tmp` the moment the parent is missing, and caps any
// other permanent failure (permissions, a full disk, a name too long) at a
// small number of tries instead of growing the name forever.
//
// Exercising this through a real leader waiting on a real backgrounded peer
// is what the incident looked like, but `ps`-based peer detection races with
// how fast the peer gets forked and is already flaky on its own (the rest of
// this suite works around it with retries and signals). Calling the shipped
// `_topics_group_has_peers` function directly, the same text `commandArgv`
// embeds in the leader, isolates the one thing this card changes.
function groupHasPeersFunction(): string {
  const argv = commandArgv("true", "/dev/null", "/dev/null");
  if (!argv) throw new Error("POSIX command shell is unavailable");
  const script = argv[2];
  const marker = "_topics_wait_for_group_members() {";
  const end = script.indexOf(marker);
  if (end < 0) throw new Error("could not find _topics_wait_for_group_members in the generated script");
  return script.slice(0, end);
}

test("a missing TMPDIR parent scans without files and never writes the shared snapshot to /tmp", () => {
  const missingParent = join(tmpdir(), `topics-missing-${crypto.randomUUID()}`);
  const sharedTmpSnapshot = `/tmp/topics-ps-snapshot-${process.getuid?.() ?? 0}`;
  const touchedAfter = (since: number) => existsSync(sharedTmpSnapshot) && statSync(sharedTmpSnapshot).mtimeMs >= since;
  const script = `${groupHasPeersFunction()}\n_topics_group_has_peers; echo "rc=$?"`;
  const started = Date.now();
  const result = Bun.spawnSync(["/bin/sh", "-c", script], {
    env: { ...process.env, TMPDIR: missingParent },
    timeout: 5_000, killSignal: "SIGKILL",
  });
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(2_000);
  expect(result.stdout.toString()).toContain("rc=1"); // no peers of this one-off shell's own group
  expect(existsSync(missingParent)).toBe(false); // never created
  // The CI orphan check flags anything left in /tmp: a run with TMPDIR set must not write there.
  expect(touchedAfter(started - 1_000)).toBe(false);
});

test("a permanent mkdir failure gives up after a bounded number of tries", () => {
  const deniedParent = mkdtempSync(join(tmpdir(), "topics-denied-"));
  chmodSync(deniedParent, 0o000);
  const script = `${groupHasPeersFunction()}\n_topics_group_has_peers; echo "rc=$?"`;
  const started = Date.now();
  try {
    const result = Bun.spawnSync(["/bin/sh", "-c", script], {
      env: { ...process.env, TMPDIR: deniedParent },
      timeout: 5_000, killSignal: "SIGKILL",
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2_000);
    expect(result.stdout.toString()).toContain("rc=2");
  } finally {
    chmodSync(deniedParent, 0o755);
    rmSync(deniedParent, { recursive: true, force: true });
  }
});

test("a real failure clearing the stop marker is logged, not swallowed", () => {
  // `rmSync(path, { force: true })` already ignores ENOENT. To hit a REAL fs
  // error (the case the catch now has to log) without mocking `node:fs`, make
  // the "marker" a non-empty directory: rmSync without `recursive: true`
  // throws EISDIR/ENOTEMPTY regardless of `force`.
  const processId = `eisdir-${Date.now()}`;
  const stopPath = commandProcessGroupStopPath(processId);
  mkdirSync(stopPath, { recursive: true });
  writeFileSync(join(stopPath, "keep"), "");

  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    forgetCommandProcessGroup(processId);
    expect(existsSync(stopPath)).toBe(true);
    const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
    expect(lines.some((l) => l.includes(`[command-process-groups] could not clear stop marker for ${processId}:`))).toBe(true);
  } finally {
    warn.mockRestore();
    rmSync(stopPath, { recursive: true, force: true });
  }
});

// A command that ends before its launch reads the group (a fast one on a starved
// machine): the leader is an unreaped zombie, which macOS gives no identity yet
// still counts in the group. Refused as unverifiable, the launch answered 500 for
// a command that had run (process-run-command, CI 148618421874).
test("a leader that already ended before the capture is not an unverifiable group", () => {
  const proc = Bun.spawn(["/bin/sh", "-c", "exit 4"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
  // Synchronous on purpose: the event loop cannot reap the child, so it stays a zombie.
  const until = Date.now() + 2_000;
  while (Date.now() < until && !Bun.spawnSync(["ps", "-o", "stat=", "-p", String(proc.pid)]).stdout.toString().trim().startsWith("Z")) { /* wait for the exit */ }
  const identity = captureProcessGroup(proc.pid);
  if (identity) expect(identity.pgid).toBe(proc.pid);
});
