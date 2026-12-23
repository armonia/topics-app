/**
 * WHERE EVERY PROCESS OF THE MACHINE WORKS, in one read, off the event loop.
 *
 * `null` = the list could not be read, or is known to be partial. It is never
 * "nobody": the caller deletes folders, so the two must not look alike.
 *
 *   macOS    one `lsof -d cwd`, checked against `ps`: a live process of ours that
 *            lsof did not name makes the answer partial.
 *   Linux    `/proc/<pid>/cwd`; one of ours that cannot be read makes it partial.
 *   Windows  no system call gives another process's directory: always null.
 *
 * LIMIT: without root the system hides the directory of other users' processes.
 * They are always there, so they cannot count as "partial" or nothing would
 * ever be freed.
 */
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { captureWithDeadline } from "./bounded-capture";

export interface ProcessCwd { command: string; cwd: string }

const DEADLINE_MS = 20_000;
const LSOF = ["/usr/sbin/lsof", "-w", "-n", "-P", "+c", "0", "-d", "cwd", "-Fpcn"];
const PS = ["/bin/ps", "-axo", "pid=,uid=,stat="];

type Run = (argv: string[]) => Promise<{ text: string; exitCode: number | null } | null>;

/** lsof escapes what its locale cannot print: under launchd an accented letter comes out as `\xc3\xa8`. */
export function decodeLsofName(name: string): string {
  if (!name.includes("\\")) return name;
  const bytes: Buffer[] = [];
  for (const [part] of name.matchAll(/\\x[0-9a-f]{2}|\\\\|\\|[^\\]+/gi)) {
    bytes.push(/^\\x/i.test(part) ? Buffer.from(part.slice(2), "hex") : Buffer.from(part === "\\\\" ? "\\" : part));
  }
  return Buffer.concat(bytes).toString("utf8");
}

/** `lsof -Fpcn` as pid -> process; a process whose directory has no path is not in it. */
export function parseLsofCwds(text: string): Map<number, ProcessCwd> {
  const out = new Map<number, ProcessCwd>();
  let pid = 0;
  let command = "";
  for (const line of text.split("\n")) {
    if (line[0] === "p") { pid = Number(line.slice(1)); command = ""; }
    else if (line[0] === "c") command = decodeLsofName(line.slice(1));
    else if (line.startsWith("n/") && pid > 0) out.set(pid, { command, cwd: decodeLsofName(line.slice(1)) });
  }
  return out;
}

/** The living processes of `uid` (0 = everybody's) in a `ps` listing; a zombie or an exiting one works nowhere. */
function livingPids(ps: string, uid: number): Set<number> {
  const out = new Set<number>();
  for (const line of ps.split("\n")) {
    const [pid, owner, state] = line.trim().split(/\s+/);
    if (pid && state && !/[ZE]/.test(state) && (uid === 0 || Number(owner) === uid)) out.add(Number(pid));
  }
  return out;
}

async function readWithLsof(run: Run, uid: number): Promise<ProcessCwd[] | null> {
  const before = await run(PS);
  const list = await run(LSOF);
  const after = await run(PS);
  // lsof exits 1 with a good answer when it could not look into some process: the count below judges it.
  if (!before || !list || !after || before.exitCode !== 0 || after.exitCode !== 0 || (list.exitCode !== 0 && list.exitCode !== 1)) return null;
  const found = parseLsofCwds(list.text);
  const still = livingPids(after.text, uid);
  // Alive on both sides of the read and not in it: the read is partial.
  const lived = [...livingPids(before.text, uid)].filter((pid) => still.has(pid));
  return lived.length > 0 && lived.every((pid) => found.has(pid)) ? [...found.values()] : null;
}

async function readProc(proc: string, uid: number): Promise<ProcessCwd[] | null> {
  const pids = (await readdir(proc)).filter((n) => /^\d+$/.test(n));
  let partial = false;
  const found = await Promise.all(pids.map(async (pid): Promise<ProcessCwd | null> => {
    try {
      const cwd = await readlink(`${proc}/${pid}/cwd`);
      return { cwd, command: (await readFile(`${proc}/${pid}/comm`, "utf8").catch(() => "")).trim() };
    } catch (err) {
      // ENOENT and ESRCH: it ended meanwhile, or it is a zombie.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return null;
      // A process that hides from its own user (`sd-pam`, `ssh-agent`) is always there: same limit as above.
      // Its links belong to root, while `/proc/<pid>` itself keeps saying the user: ask the link.
      const owner = await lstat(`${proc}/${pid}/cwd`).then((s) => s.uid, () => null);
      if (owner === uid || uid === 0) partial = true;
      return null;
    }
  }));
  const seen = found.filter((p): p is ProcessCwd => p !== null);
  return partial || seen.length === 0 ? null : seen;
}

export interface ReadProcessCwdsOptions { platform?: NodeJS.Platform; run?: Run; uid?: number; proc?: string }

export async function readProcessCwds(opts: ReadProcessCwdsOptions = {}): Promise<ProcessCwd[] | null> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return null;
  const uid = opts.uid ?? process.geteuid?.() ?? -1;
  const run: Run = opts.run ?? ((argv) => captureWithDeadline(argv, DEADLINE_MS));
  const once = () => (platform === "linux" ? readProc(opts.proc ?? "/proc", uid) : readWithLsof(run, uid)).catch(() => null);
  // A process caught between two states makes one read partial: a second look tells it from a real hole.
  return (await once()) ?? once();
}
