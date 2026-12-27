/**
 * ONE LOOK AT A LOCAL FACT: a file, a process, a launchd job. No state of its
 * own: the service hands in what it saw when the wait was made (`baseline`) and
 * gets back whether the event happened, plus a line saying what is there now.
 * A look that could not be taken is never "happened": the wait goes on.
 */
import { open, stat } from "node:fs/promises";
import { spawnCapped } from "../services/ci-evidence";

export type LocalKind = "file" | "pid" | "launchd";

export interface LocalSubject {
  kind: LocalKind;
  /** Absolute path, pid in digits, or launchd label. */
  target: string;
  contains: string | null;
  onChange: boolean;
  /** `onChange`: the file's signature; pid: the start time; launchd: the pid running. Set by `baselineOf`. */
  baseline: string | null;
}

export type Look = { happened: string | null; seen: string };

export interface LocalProbes {
  platform: NodeJS.Platform;
  run: typeof spawnCapped;
}

export const systemProbes: LocalProbes = { platform: process.platform, run: spawnCapped };

/** How much of a file `contains` reads: the end of it, where a log or a result grows. */
export const SCAN_MAX_BYTES = 64 * 1024 * 1024;
const CHUNK = 1024 * 1024;

const errorCode = (e: unknown) => (e as { code?: string } | null)?.code;

/** `absent`, or what changes when the file is written, replaced or truncated. Throws when it cannot be told. */
export async function fileSignature(path: string): Promise<string> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.mtimeNs}:${s.size}:${s.ino}`;
  } catch (e) {
    if (errorCode(e) === "ENOENT" || errorCode(e) === "ENOTDIR") return "absent";
    throw e;
  }
}

async function fileContains(path: string, text: string): Promise<boolean> {
  // Checked before the open: opening a FIFO nobody writes to never returns.
  const info = await stat(path);
  if (!info.isFile()) throw new Error("not a regular file, its text cannot be read");
  const needle = Buffer.from(text, "utf8");
  const handle = await open(path, "r");
  try {
    let position = Math.max(0, info.size - SCAN_MAX_BYTES);
    const buffer = Buffer.alloc(CHUNK + needle.length);
    let kept = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, kept, CHUNK, position);
      if (bytesRead === 0) return false;
      const filled = kept + bytesRead;
      if (buffer.subarray(0, filled).includes(needle)) return true;
      position += bytesRead;
      // The tail stays: the text may straddle two reads.
      kept = Math.min(filled, needle.length - 1);
      buffer.copyWithin(0, filled - kept, filled);
    }
  } finally { await handle.close(); }
}

async function lookAtFile(s: LocalSubject): Promise<Look> {
  const signature = await fileSignature(s.target);
  if (s.onChange) {
    if (signature === s.baseline) return { happened: null, seen: signature === "absent" ? "still absent" : "unchanged" };
    const what = signature === "absent" ? "removed" : s.baseline === "absent" ? "created" : "changed";
    return { happened: `the file was ${what}`, seen: what };
  }
  if (signature === "absent") return { happened: null, seen: "the file does not exist" };
  if (s.contains === null) return { happened: "the file exists", seen: "exists" };
  return await fileContains(s.target, s.contains)
    ? { happened: "the file contains the text", seen: "contains the text" }
    : { happened: null, seen: "exists, without the text" };
}

/** The start time of a live process, null when there is none (a zombie has finished). Throws when `ps` cannot say. */
async function startOfProcess(pid: string, probes: LocalProbes): Promise<string | null> {
  // Fixed locale and zone: `lstart` is compared with what an earlier server process read.
  const r = await probes.run(["env", "LC_ALL=C", "TZ=UTC", "ps", "-o", "stat=", "-o", "lstart=", "-p", pid], "/");
  const line = r.out.trim();
  if (r.code === 1 && !line && !r.err.trim()) return null;
  if (r.code !== 0 || !line) throw new Error(`ps exited ${r.code}: ${r.err.trim().slice(0, 200)}`);
  const [state = "", ...started] = line.split(/\s+/);
  return state.startsWith("Z") ? null : started.join(" ");
}

interface LaunchdJob { pid: string | null; lastExit: string | null }

/** The job as `launchctl list <label>` says it, null when no job has that label. */
async function launchdJob(label: string, probes: LocalProbes): Promise<LaunchdJob | null> {
  const r = await probes.run(["launchctl", "list", label], "/");
  if (r.code === 113 || /could not find service/i.test(r.err)) return null;
  if (r.code !== 0) throw new Error(`launchctl exited ${r.code}: ${r.err.trim().slice(0, 200)}`);
  return { pid: /"PID"\s*=\s*(\d+);/.exec(r.out)?.[1] ?? null, lastExit: /"LastExitStatus"\s*=\s*(-?\d+);/.exec(r.out)?.[1] ?? null };
}

async function lookAtPid(s: LocalSubject, probes: LocalProbes): Promise<Look> {
  const started = await startOfProcess(s.target, probes);
  if (started === null) return { happened: "the process has finished (its exit code is not readable from outside)", seen: "finished" };
  if (s.baseline !== null && started !== s.baseline) return { happened: "the process has finished (the pid now belongs to another one)", seen: "finished" };
  return { happened: null, seen: "still running" };
}

async function lookAtLaunchd(s: LocalSubject, probes: LocalProbes): Promise<Look> {
  const job = await launchdJob(s.target, probes);
  if (!job) return { happened: "the job is no longer loaded in launchd", seen: "not loaded" };
  const exit = job.lastExit === null ? "" : ` (last exit status ${job.lastExit})`;
  if (job.pid === null) return { happened: `the job is not running${exit}`, seen: "not running" };
  if (s.baseline !== null && job.pid !== s.baseline) return { happened: `the run being waited for ended and another one is running, pid ${job.pid}${exit}`, seen: "restarted" };
  return { happened: null, seen: `running, pid ${job.pid}` };
}

export async function look(s: LocalSubject, probes: LocalProbes): Promise<Look> {
  try {
    if (s.kind === "file") return await lookAtFile(s);
    return s.kind === "pid" ? await lookAtPid(s, probes) : await lookAtLaunchd(s, probes);
  } catch (e) {
    return { happened: null, seen: `unreadable: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}` };
  }
}

/** What has to be remembered at declaration time. Throws what makes the wait impossible to hold. */
export async function baselineOf(s: LocalSubject, probes: LocalProbes): Promise<string | null> {
  if (s.kind === "file") return s.onChange ? fileSignature(s.target) : null;
  if (s.kind === "pid") return startOfProcess(s.target, probes);
  if (probes.platform !== "darwin") throw new Error("launchd jobs can only be waited for on macOS");
  const job = await launchdJob(s.target, probes);
  if (!job) throw new Error(`launchd has no job labelled '${s.target}' for this user`);
  return job.pid;
}
