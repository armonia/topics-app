/**
 * The copy of the daily snapshot that lives OFF this machine's disk.
 *
 * WHY. `scripts/db-snapshot.ts` writes a snapshot every night and
 * `scripts/backup-restore-check.ts` proves the newest one restores, but both
 * sides of that proof sit on the same disk as the live DB. A disk failure
 * takes the database and every proof of it at once. This module copies the
 * day's snapshot to a different host over `scp` (the home Windows PC, woken
 * first by a configurable command), reads the copy back over the same channel
 * and only then writes a receipt. The wake command returns as soon as the magic
 * packet is sent, while the PC is still booting: the copy waits for the host's
 * ssh port to answer (`waitForSsh`) before the first `scp`, or `scp` dies with
 * «Connection closed» and the night is lost. `verifyOffsite` later checks the receipt
 * without touching the network: the read-back already happened at copy time,
 * so a green check means bytes that were seen coming back, not bytes assumed
 * sent.
 *
 * The snapshot grows every day, so the time a transfer may take grows with its
 * size (`transferTimeoutMs`). A dropped connection gets one more try, and a
 * copy that fails leaves its cause in `offsite-failure.json`, which the check
 * reports instead of a generic «no copy».
 *
 * Remote layout is 7 rotating slots, one per local weekday
 * (`topics-<sun|mon|tue|wed|thu|fri|sat>.db.zst`): seven days of history, each
 * night replacing its own weekday. The upload goes to `<slot>.part` and takes
 * the slot only after its read-back matched, so a failed night leaves the copy
 * of the week before untouched. A `.part` that was not verified is removed,
 * and `offsite.lock` keeps two runs from writing it at once.
 *
 *   ~/.topics/backup-offsite.json   {"dest":"backup@host.example.test:E:/topics-backups","wake":"optional wake command"}
 */
import { spawnSync } from "child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";

export interface OffsiteConfig {
  /** scp destination directory: `[user@]host:path`, e.g. `backup@host.example.test:E:/topics-backups`. */
  dest: string;
  /** Optional shell command run first to wake the host (idempotent). */
  wake?: string;
}

export interface OffsiteReceipt {
  name: string;
  slot: string;
  bytes: number;
  sha256: string;
  at: string;
}

export const RECEIPT_FILE = "offsite.json";

/** Maximum age of a receipt before the restore check goes red (days). */
export const MAX_AGE_DAYS = 2;

/** Cause of the last failed copy, next to the receipt; removed by the next good one. */
const FAILURE_FILE = "offsite-failure.json";

export type Transfer = (args: string[], timeoutMs: number) => { status: number | null; stderr: string; timedOut?: boolean };

/** How long one transfer may take: never under `floorMs`, and as long as the slowest accepted speed needs. */
export interface TransferLimits {
  floorMs: number;
  minBytesPerSec: number;
}

export const DEFAULT_LIMITS: TransferLimits = { floorMs: 600_000, minBytesPerSec: 1_000_000 };

/** Connect and handshake, on top of the time the bytes need. */
const HANDSHAKE_MS = 60_000;

export function transferTimeoutMs(bytes: number, limits: TransferLimits = DEFAULT_LIMITS): number {
  const needed = Math.ceil((bytes / limits.minBytesPerSec) * 1000);
  return Math.max(limits.floorMs, needed + Math.min(HANDSHAKE_MS, limits.floorMs));
}

/**
 * One `sftp -b` batch on the host: it stops at the first command that fails,
 * unless that command starts with `-`. Unlike `ssh`, it does not depend on the
 * host's shell (the home PC runs cmd.exe).
 */
export type HostBatch = (target: string, batch: string[]) => ReturnType<Transfer> & { stdout: string };

/** Bytes of a file on the host, null when they cannot be asked. */
export type RemoteSize = (target: string, path: string) => number | null;

/**
 * How long the copy waits for the host's ssh port after the wake command, and
 * how it asks. `probe` runs one `ssh` with the given args and returns its exit
 * code (null when it could not run). Tests replace it or shorten the times.
 */
export interface SshWait {
  /** Give up after this many ms without an answer. */
  waitMs: number;
  /** Pause between two tries, in ms. */
  everyMs: number;
  probe: (args: string[]) => number | null;
}

export const DEFAULT_SSH_WAIT: SshWait = {
  waitMs: 90_000,
  everyMs: 3_000,
  probe: (args) => spawnSync("ssh", args, { timeout: 15_000 }).status,
};

/** Synchronous pause: `copyOffsite` is synchronous and the job is a plain script. */
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** `[user@]host` of an scp destination: everything before the first `:`. */
export function sshTarget(dest: string): string {
  return dest.slice(0, dest.indexOf(":"));
}

/**
 * True when one probe shows that ssh reached the host and ran the command.
 * ssh itself exits 255 when it cannot connect or log in, and null when the
 * probe timed out; any other code is the remote shell's own. The home PC is
 * Windows, where the default shell is cmd.exe: there `true` does not exist and
 * exits 1 even though the port is perfectly alive, so «exit 0» is not the test,
 * «ssh got through» is.
 */
export const sshAnswered = (status: number | null): boolean => status !== null && status !== 255;

/**
 * Waits until `ssh <target> "exit 0"` gets through, then returns the number of
 * tries. The command is `exit 0` because cmd.exe, PowerShell and sh all know
 * it (`true` is sh only). The wake command returns while the PC is still
 * booting, so the first scp after it used to die with «Connection closed».
 * Throws, naming the host, when no try answers within `waitMs`: the caller then
 * writes no receipt and the restore check stays red with a reason.
 */
export function waitForSsh(dest: string, ssh: SshWait = DEFAULT_SSH_WAIT, sleep: (ms: number) => void = sleepSync): number {
  const target = sshTarget(dest);
  const args = ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", target, "exit 0"];
  const deadline = Date.now() + ssh.waitMs;
  let tries = 0;
  for (;;) {
    tries++;
    if (sshAnswered(ssh.probe(args))) return tries;
    if (Date.now() >= deadline) break;
    sleep(ssh.everyMs);
  }
  throw new Error(
    `off-disk host ${target} does not answer ssh after ${ssh.waitMs / 1000} s (${tries} tries): no off-disk copy, the host is switched off or off the network`,
  );
}

/** `ServerAlive*`: a connection silent for 60 s closes by itself instead of eating the whole timeout. */
const SSH_OPTS = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=4",
];
const SCP_OPTS = ["-q", ...SSH_OPTS];

/** A rename moves no bytes, so its time does not depend on the snapshot. */
const RENAME_MS = 60_000;

const WEEKDAY = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** Hosts that mean "this machine": copying there is not off-disk. */
const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]"]);

/** `topics-<sun|mon|tue|wed|thu|fri|sat>.db.zst`, by LOCAL weekday. */
export function offsiteSlot(now: Date): string {
  return `topics-${WEEKDAY[now.getDay()]}.db.zst`;
}

/**
 * Reads `<home>/.topics/backup-offsite.json` (`os.homedir()` by default).
 * Null when the file is missing; throws on malformed JSON or a
 * missing/empty `dest`.
 */
export function loadOffsiteConfig(home: string = homedir()): OffsiteConfig | null {
  const path = join(home, ".topics", "backup-offsite.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`off-disk config malformed: ${path} is not valid JSON`);
  }
  const dest = (parsed as Partial<OffsiteConfig> | null)?.dest;
  if (typeof dest !== "string" || dest.trim() === "") {
    throw new Error(`off-disk config malformed: ${path} needs a non-empty "dest"`);
  }
  const wake = (parsed as Partial<OffsiteConfig>).wake;
  return wake === undefined ? { dest } : { dest, wake };
}

/** Runs one client; `timedOut` tells a kill for time from a failure of its own. */
function runClient(command: string[], args: string[], timeoutMs: number, input?: string): ReturnType<HostBatch> {
  const started = Date.now();
  const r = spawnSync(command[0]!, [...command.slice(1), ...args], { encoding: "utf8", input, timeout: timeoutMs });
  const timedOut = r.status !== 0 && Date.now() - started >= timeoutMs;
  return { status: r.status, stderr: String(r.stderr ?? "").trim(), stdout: String(r.stdout ?? ""), timedOut };
}

/** Runs `scp`; `command` is replaceable so a test can put a fake one in its place. */
export function scpTransfer(command: string[] = ["scp"]): Transfer {
  return (args, timeoutMs) => runClient(command, args, timeoutMs);
}

/** Runs `sftp` with the batch on stdin; `command` is replaceable like `scpTransfer`'s. */
export function batchRunner(command: string[] = ["sftp"], timeoutMs: number = RENAME_MS): HostBatch {
  return (target, batch) => runClient(command, [...SSH_OPTS, "-b", "-", target], timeoutMs, `${batch.join("\n")}\n`);
}

/**
 * `sftp` takes `E:/x` as relative to the login directory and answers «not
 * found»: the Windows server wants `/E:/x`. `scp` needs no such help.
 */
const batchPath = (path: string): string => (/^[A-Za-z]:/.test(path) ? `/${path}` : path);

/** Asks a size over `sftp`. Only used to say how far a failed transfer got. */
export function askRemoteSize(command: string[] = ["sftp"]): RemoteSize {
  const run = batchRunner(command, 30_000);
  return (target, path) => {
    const r = run(target, [`ls -ln "${batchPath(path)}"`]);
    if (r.status !== 0) return null;
    const line = r.stdout.split("\n").find((l) => l.startsWith("-"));
    const size = Number(line?.trim().split(/\s+/)[4]);
    return Number.isInteger(size) ? size : null;
  };
}

/** What `ssh` and `scp` print when the line goes away under them. */
const DROPPED = /connection (closed|reset|lost|timed out)|lost connection|broken pipe|not responding/i;

/** Streamed in 8 MB chunks: the snapshot is large and this runs on a box already short of RAM. */
const sha256File = (path: string): string => {
  const hasher = new Bun.CryptoHasher("sha256");
  const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
  const fd = openSync(path, "r");
  try {
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      hasher.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hasher.digest("hex") as string;
};

/** Host part of an scp destination: before the first `:`, after `user@`. */
function destHost(dest: string): string | null {
  const colon = dest.indexOf(":");
  if (colon < 0) return null;
  const before = dest.slice(0, colon);
  const at = before.lastIndexOf("@");
  return (at >= 0 ? before.slice(at + 1) : before).toLowerCase();
}

/**
 * Gives the verified `part` the name of `slot`, keeping a whole copy on the
 * host at every step. A plain rename replaces the slot where the server can.
 * Where it cannot, the old copy steps aside to `<slot>.old` and leaves only
 * once the new one is in place; the batch stops before touching anything if
 * `part` is not there, and before removing `.old` if the second rename fails.
 * Once the new copy has the slot, how the removal of `.old` ends does not
 * matter: a line that drops there must not turn a good copy into a failed one.
 */
function renameIntoSlot(run: HostBatch, target: string, part: string, slot: string): ReturnType<HostBatch> {
  const [from, to, old] = [part, slot, `${slot}.old`].map((p) => `"${batchPath(p)}"`);
  const done = (renamed: ReturnType<HostBatch>): ReturnType<HostBatch> => {
    if (renamed.status === 0) run(target, [`-rm ${old}`]);
    return renamed;
  };
  const direct = run(target, [`rename ${from} ${to}`]);
  if (direct.status === 0 || direct.timedOut || DROPPED.test(direct.stderr)) return done(direct);
  // A night that stopped half way left the day's old copy under `.old` alone: it takes the day's name back first.
  if (run(target, [`ls ${to}`]).status !== 0) run(target, [`rename ${old} ${to}`]);
  return done(run(target, [`ls ${from}`, `-rm ${old}`, `-rename ${to} ${old}`, `rename ${from} ${to}`]));
}

/**
 * Removes `part`, only while the slot or its `.old` holds a whole copy:
 * without either, `part` may be the only one. Best effort, a host that does
 * not answer keeps it.
 */
function discardPart(run: HostBatch, target: string, part: string, slot: string): void {
  for (const whole of [slot, `${slot}.old`]) {
    // The batch stops at a failing `ls`, so the removal runs only if `whole` is there.
    if (run(target, [`ls "${batchPath(whole)}"`, `-rm "${batchPath(part)}"`]).status === 0) return;
  }
}

/** Held for the whole copy, next to the receipt: two runs would write the same `.part`. */
const LOCK_FILE = "offsite.lock";

/** No copy lasts this long: an older lock is a leftover, whatever process has its pid now. */
const LOCK_STALE_MS = 12 * 3_600_000;

/** True while the run that wrote `path` may still be copying. */
function lockHeld(path: string): boolean {
  try {
    if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) return false;
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process is there, it just belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the lock and returns how to release it; throws while another run holds it. */
function takeLock(backupsDir: string): () => void {
  const path = join(backupsDir, LOCK_FILE);
  const create = (): void => writeFileSync(path, String(process.pid), { flag: "wx" });
  try {
    create();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (lockHeld(path)) throw new Error(`off-disk copy already running (lock ${path}): this run copies nothing`);
    rmSync(path, { force: true });
    create();
  }
  return () => rmSync(path, { force: true });
}

/**
 * Copies `<backupsDir>/<name>` to the off-disk destination under a provisional
 * name, reads it back over the same channel, and on hash match renames it onto
 * the day's slot and writes the receipt. Throws on a same-machine destination,
 * a failed transfer or rename, or a read-back that differs; in those cases no
 * receipt is written, and a failed copy records its cause.
 * After the wake command it waits for the host's ssh port (`waitForSsh`), so
 * the upload starts on a booted host.
 */
export function copyOffsite(
  backupsDir: string,
  name: string,
  cfg: OffsiteConfig,
  now: Date = new Date(),
  transfer: Transfer = scpTransfer(),
  ssh: SshWait = DEFAULT_SSH_WAIT,
  {
    limits = DEFAULT_LIMITS,
    remoteSize = askRemoteSize(),
    runBatch = batchRunner(),
  }: { limits?: TransferLimits; remoteSize?: RemoteSize; runBatch?: HostBatch } = {},
): OffsiteReceipt {
  if (LOCAL_HOSTS.has(destHost(cfg.dest) ?? "")) {
    throw new Error("off-disk destination is this machine");
  }
  try {
    const release = takeLock(backupsDir);
    try {
      const receipt = sendAndReadBack(backupsDir, name, cfg, now, transfer, ssh, limits, remoteSize, runBatch);
      rmSync(join(backupsDir, FAILURE_FILE), { force: true });
      return receipt;
    } finally {
      release();
    }
  } catch (err) {
    const failure = { name, at: now.toISOString(), cause: (err as Error).message };
    writeFileSync(join(backupsDir, FAILURE_FILE), `${JSON.stringify(failure, null, 2)}\n`);
    throw err;
  }
}

function sendAndReadBack(
  backupsDir: string,
  name: string,
  cfg: OffsiteConfig,
  now: Date,
  transfer: Transfer,
  ssh: SshWait,
  limits: TransferLimits,
  remoteSize: RemoteSize,
  runBatch: HostBatch,
): OffsiteReceipt {
  const wakeAndWait = (): void => {
    // Idempotent by contract; a host that stays down fails below at ssh or scp time.
    if (cfg.wake) spawnSync("/bin/sh", ["-c", cfg.wake], { timeout: 180_000 });
    waitForSsh(cfg.dest, ssh);
  };
  // Still before the receipt is removed: a host that never answers changes nothing on disk.
  wakeAndWait();
  const slot = offsiteSlot(now);
  const localFile = join(backupsDir, name);
  const bytes = statSync(localFile).size;
  const timeoutMs = transferTimeoutMs(bytes, limits);
  const remote = `${cfg.dest}/${slot}`;
  const target = sshTarget(cfg.dest);

  /** One step on the host, tried a second time (and no more) only if the connection dropped. */
  const send = (step: string, run: () => ReturnType<Transfer>, limitMs: number, arrived: () => number | null): void => {
    const progress = (): string => `${arrived() ?? "unknown"} of ${bytes} bytes`;
    for (let attempt = 1; ; attempt++) {
      const r = run();
      if (r.status === 0) return;
      const said = r.stderr || `exit ${r.status}`;
      if (r.timedOut) {
        throw new Error(`off-disk ${step} timed out after ${Math.round(limitMs / 1000)} s at ${progress()}`);
      }
      if (!DROPPED.test(said)) throw new Error(`off-disk ${step} failed: ${said}`);
      const reached = progress();
      if (attempt > 1) {
        throw new Error(`off-disk ${step} failed: connection dropped twice, the second time at ${reached}: ${said}`);
      }
      console.error(`[backup-offsite] ${step}: connection dropped at ${reached}, trying once more`);
      try {
        wakeAndWait();
      } catch {
        throw new Error(`off-disk ${step} failed at ${reached}: ${target} stopped answering (switched off or off the network)`);
      }
    }
  };

  const part = `${remote}.part`;
  const remotePath = remote.slice(target.length + 1);
  const partPath = `${remotePath}.part`;
  const partSize = (): number | null => remoteSize(target, partPath);
  const discard = (): void => discardPart(runBatch, target, partPath, remotePath);
  const scratchDir = mkdtempSync(join(tmpdir(), "topics-offsite-"));
  try {
    const scratchFile = join(scratchDir, slot);
    const sha256 = sha256File(localFile);
    try {
      // Every try starts without a `.part`, so the bytes counted after a drop are its own.
      const upload = (): ReturnType<Transfer> => {
        discard();
        return transfer([...SCP_OPTS, localFile, part], timeoutMs);
      };
      send("copy", upload, timeoutMs, partSize);
      // Read it back before believing it: an upload nobody re-read is a guess.
      const readBytes = (): number => (existsSync(scratchFile) ? statSync(scratchFile).size : 0);
      send("read-back", () => transfer([...SCP_OPTS, part, scratchFile], timeoutMs), timeoutMs, readBytes);
      if (sha256File(scratchFile) !== sha256) throw new Error("off-disk copy differs after read-back");
    } catch (err) {
      // An unverified `.part` is only weight on the host. After a failed rename it is kept: it was verified.
      discard();
      throw err;
    }
    // From here the slot changes under the receipt that may vouch for it: that receipt goes first.
    rmSync(join(backupsDir, RECEIPT_FILE), { force: true });
    send("rename", () => renameIntoSlot(runBatch, target, partPath, remotePath), RENAME_MS, partSize);
    const receipt: OffsiteReceipt = { name, slot, bytes, sha256, at: now.toISOString() };
    const staging = join(backupsDir, ".offsite.json.tmp");
    writeFileSync(staging, `${JSON.stringify(receipt, null, 2)}\n`);
    renameSync(staging, join(backupsDir, RECEIPT_FILE));
    return receipt;
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/** The recorded cause of a failed copy of `name`, null when there is none to read. */
function failureOf(backupsDir: string, name: string): string | null {
  try {
    const f = JSON.parse(readFileSync(join(backupsDir, FAILURE_FILE), "utf8")) as { name?: unknown; at?: unknown; cause?: unknown };
    return f.name === name && typeof f.cause === "string" ? `last attempt (${String(f.at)}) failed: ${f.cause}` : null;
  } catch {
    return null;
  }
}

function parseReceipt(backupsDir: string, home: string): OffsiteReceipt {
  const path = join(backupsDir, RECEIPT_FILE);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      const hint = existsSync(join(home, ".topics", "backup-offsite.json"))
        ? "no attempt left a cause: the job may have been stopped half way"
        : "configure ~/.topics/backup-offsite.json";
      throw new Error(`no off-disk copy: ${path} does not exist (${hint})`);
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`off-disk receipt malformed: ${path} is not valid JSON`);
  }
  const r = parsed as Partial<OffsiteReceipt>;
  if (
    typeof r.name !== "string" || r.name === "" ||
    typeof r.slot !== "string" || r.slot === "" ||
    typeof r.bytes !== "number" || !Number.isInteger(r.bytes) || r.bytes < 0 ||
    typeof r.sha256 !== "string" || r.sha256 === "" ||
    typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))
  ) {
    throw new Error(`off-disk receipt malformed: ${path} has missing or invalid fields`);
  }
  return r as OffsiteReceipt;
}

/**
 * Checks the copy-time receipt against the newest local snapshot. Never
 * contacts the remote: the read-back already happened when the receipt was
 * written. Returns the receipt when every check holds, even if a later attempt
 * failed (it never reached the slot); otherwise the recorded cause of that
 * attempt is the message.
 */
export function verifyOffsite(
  backupsDir: string,
  latest: string,
  now: Date = new Date(),
  home: string = homedir(),
): OffsiteReceipt {
  try {
    return checkReceipt(backupsDir, latest, now, home);
  } catch (err) {
    const failure = failureOf(backupsDir, latest);
    if (failure) throw new Error(`no off-disk copy of ${latest}: ${failure}`);
    throw err;
  }
}

function checkReceipt(backupsDir: string, latest: string, now: Date, home: string): OffsiteReceipt {
  const receipt = parseReceipt(backupsDir, home);
  if (receipt.name !== latest) {
    throw new Error(`off-disk copy is of another day: receipt covers ${receipt.name}, latest snapshot is ${latest}`);
  }
  const sha256 = sha256File(join(backupsDir, latest));
  if (sha256 !== receipt.sha256) {
    throw new Error(`off-disk receipt no longer matches ${latest}: the snapshot changed since it was copied`);
  }
  const ageDays = (now.getTime() - Date.parse(receipt.at)) / 86_400_000;
  if (ageDays > MAX_AGE_DAYS) {
    throw new Error(`off-disk copy is ${Math.floor(ageDays)} days old (receipt from ${receipt.at})`);
  }
  return receipt;
}
