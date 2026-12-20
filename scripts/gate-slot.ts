/**
 * THE LOCK PROTOCOL OF THE GATE SEMAPHORE, in one place.
 *
 * WHY IT WAS EXTRACTED. `scripts/slot.ts` wrapped the four expensive scripts,
 * and the brake lived in the SCRIPT: `bun run test:unit` passed the semaphore,
 * `bun test ./client/src ./server ...` typed by hand did not. Measured on
 * 2026-08-27 at 02:40 with the board declaring a cap of one agent: loadavg 52.9
 * on 12 cores, 90 node/bun processes, and TWO full `bun test` runs alive at
 * once from the SAME worktree, one 12 min 54 s old and the other about 4 min.
 * Neither had gone through a slot, because neither had gone through a script.
 *
 * So the counter has to be reachable from BELOW the scripts too: from inside
 * the test process itself (`tests/setup/bun-test-preload.ts`, which bun loads
 * for every `bun test` run in this repo). Two callers, one protocol, one
 * directory of lock files: this module.
 *
 * IT FAILS OPEN, ALWAYS, exactly like the wrapper that used to own it. Every
 * error path returns "no slot held" and lets the caller run. A throttle that
 * can block a gate is worse than no throttle: it would turn a bug in this file
 * into a turn that never finishes.
 *
 * Env: TOPICS_GATE_SLOTS      how many may run at once (default cores/4, min 2)
 *      TOPICS_GATE_SLOTS=0 or CI  disables the throttle entirely
 *      TOPICS_GATE_SLOT_DIR   where the lock files live (tests use their own)
 *      TOPICS_GATE_HELD       set by whoever already holds one, so a nested run
 *                             does not queue behind its own parent
 *      TOPICS_GATE_MAX_WAIT_MS  how long to queue before running unthrottled
 */
import { cpus } from "node:os";
import { createHash } from "node:crypto";
import { mkdirSync, openSync, closeSync, writeSync, writeFileSync, readFileSync, unlinkSync, readdirSync, statSync, rmdirSync } from "node:fs";
import { join, dirname } from "node:path";

/**
 * Machine-wide by default. Overridable so a test can hold its own counter
 * instead of fighting the real one - the tests of this file run inside
 * `test:unit`, which is itself holding a slot while they execute.
 */
export function slotDir(): string {
  return process.env.TOPICS_GATE_SLOT_DIR || "/tmp/topics-gate-slots"; // allow-shared-tmp: the counter IS machine-wide, that is its whole point
}

/**
 * The marker that says "this process tree is already inside a slot".
 *
 * Without it the semaphore would deadlock against itself the moment it moved
 * below the scripts: `bun run test:unit` takes a slot in the wrapper and then
 * the test process would ask for a second one, and with a single slot free the
 * suite would wait for a slot its own parent is holding.
 */
export const GATE_HELD_ENV = "TOPICS_GATE_HELD";

// The line `slot.ts` prints when it holds a slot, read by the board's check
// runner to restart its cap: see shared/slot-acquired.ts. Only the writing side
// travels through here, because only `slot.ts` sits below this module; the
// readers (`review-checks.ts`, the tests) take the prefix and the parser from
// `shared/slot-acquired` directly, so re-exporting those two here left them
// with no caller at all.
export { slotAcquiredLine } from "../shared/slot-acquired";

/**
 * Past this, waiting has cost more than the contention it was avoiding.
 * `TOPICS_GATE_MAX_WAIT_MS` moves it, which is also how a bench measures the
 * queue without sitting in it for ten minutes.
 */
function defaultMaxWaitMs(): number {
  const raw = process.env.TOPICS_GATE_MAX_WAIT_MS;
  if (raw == null || raw === "") return 10 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 10 * 60_000;
}
const POLL_MS = 700;

/**
 * HOW LONG A GATE WAITS FOR ANOTHER RUN OF ITSELF, longer than the count wait on
 * purpose, and still a limit (SLOT-02: it fails open, never forever).
 *
 * Ten minutes was the same deadline as the count, and it is shorter than a full
 * unit suite on a loaded machine. Measured 14/09/2026 at 01:08: two
 * `test:unit:shards` from two cards alive together, 11 GB each, because the
 * second one had waited its ten minutes and then started "alongside". Running
 * alongside on a machine that is already slow makes both slower, which makes the
 * next overlap longer: the fail-open was feeding the swap it should prevent.
 * The holder is still reaped when it dies (`reapStale`) and killed at its
 * wall-clock limit (`TOPICS_GATE_MAX_RUN_MS`), so a long wait here cannot be a
 * wait on nobody. Thirty minutes plus the ten of the count stays under the 50
 * minutes an agent's `update_task` waits for its checks.
 */
export function defaultNameMaxWaitMs(): number {
  const raw = process.env.TOPICS_GATE_NAME_MAX_WAIT_MS;
  if (raw == null || raw === "") return 30 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 30 * 60_000;
}

/** True when this process is already covered by a slot somebody else took. */
export function alreadyHeld(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env[GATE_HELD_ENV];
  return v != null && v !== "" && v !== "0";
}

export function slotCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TOPICS_GATE_SLOTS;
  if (raw != null && raw !== "") {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  }
  // A full suite, a tsc and an eslint each happily take several cores. A quarter
  // of the machine per concurrent gate leaves room for the app, the server and
  // the person using them.
  if (env.CI) return 0;
  return Math.max(2, Math.floor((cpus().length || 4) / 4));
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * WHICH OF THESE PIDS ARE STOPPED (`ps` state `T`), so a frozen holder stops
 * holding.
 *
 * `kill(pid, 0)` answers "alive" for a process under SIGSTOP, and both freezers
 * of the server stop whole trees: the load governor a check round (`slot.ts`
 * included), the swap freezer an agent's background command. A holder frozen
 * that way kept its name file and its numbered slot, so every other run of the
 * same gate waited the full name deadline and then started "alongside", all at
 * once, on a machine that was frozen precisely because it was loaded (card
 * cda99908, findings 2 and 15). A stopped holder is doing no work: its place
 * goes to the next run, and when it is continued it queues again for it before
 * its command goes on (`reclaimAfterStop`).
 *
 * Only a holder that DOES queue again is reaped this way: see `QUEUE_AGAIN_SUFFIX`.
 *
 * Fails toward the old reading: if `ps` does not answer, nobody is stopped.
 * `TOPICS_GATE_PS` names another `ps` (a test's script that prints the states
 * it is given), so the whole probe runs in the tests, no signal sent.
 */
export function stoppedByPs(pids: readonly number[]): Set<number> {
  const out = new Set<number>();
  for (const [pid, stat] of psStates(pids)) if (stat.startsWith("T")) out.add(pid);
  return out;
}

/** The `ps` state of each pid that answered; empty when `ps` does not. */
export function psStates(pids: readonly number[]): Map<number, string> {
  if (pids.length === 0) return new Map();
  try {
    const r = Bun.spawnSync([process.env.TOPICS_GATE_PS || "ps", "-o", "pid=,stat=", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore" });
    return parsePsStates(r.stdout.toString());
  } catch { return new Map(); /* no answer: nobody is stopped */ }
}

/** `ps -o pid=,stat=` lines, as pid -> state. */
export function parsePsStates(out: string): Map<number, string> {
  const states = new Map<number, string>();
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\S+)/);
    if (m) states.set(Number(m[1]), m[2]!);
  }
  return states;
}

/**
 * THE MARK OF A HOLDER THAT QUEUES AGAIN WHEN CONTINUED, next to its lock file
 * and holding the same pid.
 *
 * Only `slot.ts` has that handler. The bun-test preload and the e2e shards take
 * their place from inside the process that runs the work, so nothing stops them
 * again on SIGCONT: reaping them while stopped let the next run in, and the
 * continued one then ran beside it, "one per name" broken (review of 31/10,
 * third round: two `bun test` side by side). Their place stays theirs while
 * stopped, as before. A side file, not a change of the lock file: other
 * worktrees run older copies of this module, which read the lock as a bare pid
 * and skip any name that does not end in `.pid`.
 */
const QUEUE_AGAIN_SUFFIX = ".requeue";

function marksQueueAgain(path: string, raw: string): boolean {
  try { return readFileSync(path + QUEUE_AGAIN_SUFFIX, "utf8").trim() === raw; } catch { return false; }
}

/**
 * A slot whose holder is gone is free: a killed run must not park a slot
 * forever. Nor must a STOPPED one that will queue again (see `stoppedByPs`
 * and `QUEUE_AGAIN_SUFFIX`): one `ps` per pass, for the live holders only.
 */
function reapStale(dir: string): void {
  const live: { path: string; raw: string; pid: number }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".pid")) continue;
    const p = join(dir, name);
    try {
      const raw = readFileSync(p, "utf8").trim();
      const pid = Number(raw);
      if (!Number.isFinite(pid) || !alive(pid)) { unlinkIfStill(p, raw); unlinkIfStill(p + QUEUE_AGAIN_SUFFIX, raw); }
      // An output claim stays with a stopped writer: it will write again.
      else if (pid !== process.pid && !name.startsWith("out-")) live.push({ path: p, raw, pid });
    } catch { /* someone else reaped it first */ }
  }
  if (live.length === 0) return;
  const frozen = stoppedByPs(live.map((l) => l.pid));
  const candidates = live.filter((l) => frozen.has(l.pid) && marksQueueAgain(l.path, l.raw));
  if (candidates.length === 0) return;
  // The first `ps` can be slow, and a holder continued meanwhile has already
  // had its SIGCONT: taking its file now would leave it unaware it lost it.
  // Ask again just before unlinking, so the window is the second answer's age.
  const still = stoppedByPs(candidates.map((l) => l.pid));
  for (const l of candidates) if (still.has(l.pid)) unlinkIfStill(l.path, l.raw);
}

/**
 * Removes a lock file only while it still says what this pass read in it.
 *
 * Every waiter reaps, and between the read and the unlink there is a `ps`.
 * Waiters that all read the same stopped holder used to unlink in turn, each
 * one the file the previous one had just TAKEN: up to four `typecheck` at once
 * behind one frozen holder (review of card cda99908, 30/10). Reading again
 * narrows that window from a `ps` to two system calls.
 */
function unlinkIfStill(path: string, raw: string): void {
  // The read and the unlink are two calls: without a lock, waiter A can unlink
  // and take the name between B's read and B's unlink, and B then removes A's
  // fresh file (four `typecheck` at once, flaky). One reaper at a time makes
  // the pair atomic against other reapers; takers only create when absent.
  const guard = join(dirname(path), REAP_GUARD);
  try { mkdirSync(guard); } catch {
    try { if (Date.now() - statSync(guard).mtimeMs > REAP_GUARD_STALE_MS) rmdirSync(guard); } catch { /* gone or taken */ }
    return; // another run is reaping: the next poll tries again
  }
  try { if (readFileSync(path, "utf8").trim() === raw) unlinkSync(path); } catch { /* someone else reaped it first */ }
  finally { try { rmdirSync(guard); } catch { /* already gone */ } }
}

/** Directory held while a lock file is checked and removed; not `.pid`, so never scanned as a lock. */
const REAP_GUARD = "reap.guard";
/** A guard older than this belongs to a reaper that died inside it. */
const REAP_GUARD_STALE_MS = 10_000;

/**
 * Takes a lock file by exclusive create, or returns null if it is taken by a
 * process that is still alive. `wx` is the whole mutual exclusion: exclusive
 * create is atomic, so two callers racing for the same name cannot both win.
 */
function takeFile(path: string, queuesAgain = false): (() => void) | null {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    // Without the mark the place is simply not reaped while stopped: failing
    // to write it only brings back the old reading.
    if (queuesAgain) try { writeFileSync(path + QUEUE_AGAIN_SUFFIX, String(process.pid)); } catch { /* unmarked */ }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Only OUR file: a holder that was stopped had its file reaped and taken
      // by the next run, and unlinking that one would let a third run in.
      try { if (ours(path)) unlinkSync(path); } catch { /* already reaped */ }
      try { if (queuesAgain && ours(path + QUEUE_AGAIN_SUFFIX)) unlinkSync(path + QUEUE_AGAIN_SUFFIX); } catch { /* already gone */ }
    };
  } catch { return null; }
}

function ours(path: string): boolean {
  try { return readFileSync(path, "utf8").trim() === String(process.pid); } catch { return false; }
}

/**
 * ONE RUN PER CHECK NAME, MACHINE-WIDE, on top of the count of slots.
 *
 * The numbered slots bound HOW MANY expensive commands run together; they say
 * nothing about WHICH. With three slots that means three `eslint` at once, from
 * three worktrees that each think they are alone: measured 2026-09-07, two
 * concurrent lints held 1.3 GB and a `tsc` 550 MB each, and none of them was
 * any faster for having started early.
 *
 * Two runs of the same gate are also the case where waiting costs nothing: they
 * do identical work on different trees, so serialising them gives each one back
 * its normal duration instead of making both take twice as long.
 *
 * FAILS OPEN like everything else here: if the name lock cannot be taken within
 * the deadline, the command runs anyway. And it is taken BEFORE the numbered
 * slot, never after: a caller queueing for a name while holding a slot would be
 * parking one of the few slots the machine has.
 */
function nameLockPath(dir: string, label: string): string {
  const key = createHash("sha1").update(label.trim().toLowerCase()).digest("hex").slice(0, 12);
  return join(dir, `name-${key}.pid`);
}

interface AcquireOptions {
  /** How long to queue before giving up and running unthrottled. */
  maxWaitMs?: number;
  /** How long to wait for another run of the SAME gate, when that must be
   *  longer than the count wait (the check wrappers: see
   *  `defaultNameMaxWaitMs`). Absent = the same as `maxWaitMs`. */
  nameMaxWaitMs?: number;
  /** Where the wait notices go. Silent by default in a test process. */
  onWait?: (message: string) => void;
  /** Checked between two polls: true gives up the wait, releasing what it took. */
  aborted?: () => boolean;
  /** This run queues again when continued after a freeze (`reclaimAfterStop`),
   *  so its place may go to the next run while it is stopped. Only `slot.ts`. */
  queuesAgainOnContinue?: boolean;
}

/** What `acquireSlot` hands back: the release, plus whether the place is still this run's. */
export interface SlotHold {
  (): void;
  /** True when the slot or the name file was reaped while this run was stopped. */
  lost: () => boolean;
}

/**
 * Returns the release function, or null when it gave up and the caller should
 * run anyway (unthrottled). Never throws: see the header.
 */
export function acquireSlot(slots: number, label: string, opts: AcquireOptions = {}): SlotHold | null {
  const wait = acquireSteps(slots, label, opts);
  for (;;) {
    const step = wait.next();
    if (step.done) return step.value;
    Bun.sleepSync(step.value);
  }
}

/**
 * The same wait, without blocking the process: for a run that must go on
 * hearing its signals while it queues (`reclaimAfterStop`).
 */
export async function acquireSlotAsync(slots: number, label: string, opts: AcquireOptions = {}): Promise<SlotHold | null> {
  const wait = acquireSteps(slots, label, opts);
  for (;;) {
    const step = wait.next();
    if (step.done) return step.value;
    await Bun.sleep(step.value);
  }
}

/** The wait itself: yields how long to sleep before the next poll. */
function* acquireSteps(slots: number, label: string, opts: AcquireOptions): Generator<number, SlotHold | null> {
  const dir = slotDir();
  const maxWaitMs = opts.maxWaitMs ?? defaultMaxWaitMs();
  const notify = opts.onWait ?? ((m: string) => console.error(m));
  const aborted = opts.aborted ?? (() => false);
  try {
    mkdirSync(dir, { recursive: true });
    const startedAt = Date.now();
    const nameDeadline = startedAt + (opts.nameMaxWaitMs ?? maxWaitMs);
    let announced = false;
    // The name lock comes first (see `nameLockPath`), and it is released with
    // the numbered slot: two files, one lifetime, so a caller cannot end up
    // holding half the pair.
    let releaseName: (() => void) | null = null;
    let announcedName = false;
    const namePath = nameLockPath(dir, label);
    for (;;) {
      reapStale(dir);
      releaseName = takeFile(namePath, opts.queuesAgainOnContinue);
      if (releaseName) break;
      if (Date.now() >= nameDeadline) {
        notify(`[slot] ${label}: another ${label} has been running for ${Math.round((opts.nameMaxWaitMs ?? maxWaitMs) / 60_000)} min, running alongside it.`);
        break;
      }
      if (!announcedName) {
        announcedName = true;
        notify(`[slot] ${label}: another ${label} is already running on this machine, waiting for it.`);
      }
      yield POLL_MS;
      if (aborted()) return null;
    }
    const withName = (release: () => void, slotPath: string): SlotHold =>
      Object.assign(() => { release(); releaseName?.(); }, {
        lost: () => !ours(slotPath) || (releaseName != null && !ours(namePath)),
      });
    // With a name wait of its own, the count gets its own wait from here: time
    // spent behind the same gate is not time spent behind the others. Without
    // one (the bun-test preload, the e2e shards) there is ONE deadline for the
    // two, as before: those callers must not start waiting twice as long.
    const deadline = opts.nameMaxWaitMs == null ? startedAt + maxWaitMs : Date.now() + maxWaitMs;
    for (;;) {
      reapStale(dir);
      for (let i = 0; i < slots; i++) {
        const slotPath = join(dir, `${i}.pid`);
        const release = takeFile(slotPath, opts.queuesAgainOnContinue);
        if (release) return withName(release, slotPath);
      }
      if (Date.now() >= deadline) {
        notify(`[slot] ${label}: ${Math.round(maxWaitMs / 60_000)} min of waiting, running anyway (unthrottled).`);
        // The name lock still has to come back: giving up on the COUNT is not
        // giving up on "one lint at a time", and a leaked name file would stop
        // the next run of this gate for as long as this process lives.
        releaseName?.();
        return null;
      }
      if (!announced) {
        announced = true;
        notify(`[slot] ${label}: all ${slots} gate slots are busy, waiting for one.`);
      }
      yield POLL_MS;
      if (aborted()) { releaseName?.(); return null; }
    }
  } catch (e) {
    notify(`[slot] ${label}: throttle unavailable (${e instanceof Error ? e.message : e}), running unthrottled.`);
    return null;
  }
}

/**
 * A RUN CONTINUED AFTER A FREEZE QUEUES AGAIN for the place it lost.
 *
 * A stopped holder is reaped (`stoppedByPs`) so the gate does not wait on it,
 * but the freeze ends: the swap freezer and the load governor both continue
 * the tree, and the run used to go on next to the one that had taken its name,
 * two `typecheck` at once (card cda99908, finding 15). Called by `slot.ts` on
 * SIGCONT: if the place is gone, the command is stopped again (`pause`), the
 * run waits like any other, and the command goes on once it holds a place.
 *
 * THE WAIT DOES NOT BLOCK. A `sleepSync` here kept `slot.ts` deaf for the
 * whole queue: a SIGTERM was handled only at its end, and the command stayed
 * stopped meanwhile (review of 31/10). `opts.aborted` ends the wait early;
 * the command is continued in every case, so a terminating signal reaches it.
 *
 * Returns what to release at the end: the same hold when nothing was lost,
 * the new one, or null when the new wait gave up (unthrottled, as any wait).
 */
export async function reclaimAfterStop(
  hold: SlotHold,
  slots: number,
  label: string,
  pause: (sig: "SIGSTOP" | "SIGCONT") => void,
  opts: AcquireOptions = {},
): Promise<SlotHold | null> {
  if (!hold.lost()) return hold;
  pause("SIGSTOP");
  try {
    hold();
    return await acquireSlotAsync(slots, label, opts);
  } finally {
    pause("SIGCONT");
  }
}

/**
 * WHO IS WRITING THAT FILE, so two runs cannot report into the same one.
 *
 * The second half of the same measurement: both of those `bun test` runs were
 * writing `/tmp/unit.xml`, a path nothing in the repo had ever declared. The
 * later one overwrote the earlier one, so whoever read that file read a verdict
 * that could belong to another run - and a gate that promotes or fails a
 * delivery on somebody else's result is worse than a gate that is simply slow.
 *
 * The claim lives next to the slots, keyed by the ABSOLUTE output path, and it
 * is reaped by liveness like a slot: a claim left behind by a dead run is not a
 * claim. Returns the release function, or null when a LIVE process holds it.
 */
export function claimOutfile(absolutePath: string): (() => void) | null {
  const dir = slotDir();
  try {
    mkdirSync(dir, { recursive: true });
    const key = createHash("sha1").update(absolutePath).digest("hex").slice(0, 16);
    const p = join(dir, `out-${key}.pid`);
    const taken = takeFile(p);
    if (taken) return taken;
    // Taken: only a LIVE holder counts. Anything else - an unreadable file, a
    // pid that is gone - is rubbish from a dead run and gets cleared, because
    // refusing on rubbish is the one failure mode this must not have.
    let holder = 0;
    try { holder = Number(readFileSync(p, "utf8").trim()); } catch { holder = 0; }
    if (Number.isFinite(holder) && holder > 0 && alive(holder)) return null;
    try { unlinkSync(p); } catch { /* someone else cleared it first */ }
    return takeFile(p) ?? (() => {});
  } catch {
    // Fails open like the rest: if the claim cannot be written, nobody is
    // stopped. What must never happen is a broken claim file blocking a run.
    return () => {};
  }
}
