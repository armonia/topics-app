/**
 * WHERE EVERY PROCESS OF THE MACHINE WORKS, in one read, off the event loop.
 *
 * `unread` = the list could not be read, or is known to be partial, and who made
 * it so. It is never "nobody": the caller deletes folders, so the two must not
 * look alike.
 *
 *   macOS    one `lsof -d cwd`, checked against `ps`: a live process of ours that
 *            lsof did not name makes the answer partial.
 *   Linux    `/proc/<pid>/cwd`; one of ours refused at every look makes it partial.
 *   Windows  no system call gives another process's directory: always unread.
 *
 * LIMIT: without root the system hides the directory of other users' processes.
 * They are always there, so they cannot count as "partial" or nothing would
 * ever be freed.
 */
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { captureWithDeadline } from "./bounded-capture";

export interface ProcessCwd { command: string; cwd: string }
/** `unread` names the culprit for a person; `detail` is for the log. */
export interface UnreadProcesses { unread: string; detail?: string }
export type ProcessRead = ProcessCwd[] | UnreadProcesses;

const DEADLINE_MS = 20_000;
const LSOF = ["/usr/sbin/lsof", "-w", "-n", "-P", "+c", "0", "-d", "cwd", "-Fpcn"];
/** Everything a process holds open, its directory included: `f` tells which name is the directory. */
const LSOF_ALL = ["/usr/sbin/lsof", "-w", "-n", "-P", "+c", "0", "-Fpcfn"];
const PS = ["/bin/ps", "-axo", "pid=,uid=,stat=,ucomm="];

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

/** `lsof -Fpcfn`: one entry per path, and the pids whose directory was named (a process without it was not read in full). */
export function parseLsofPaths(text: string): { paths: ProcessCwd[]; read: Set<number> } {
  const paths: ProcessCwd[] = [];
  const read = new Set<number>();
  let pid = 0;
  let command = "";
  let fd = "";
  for (const line of text.split("\n")) {
    if (line[0] === "p") { pid = Number(line.slice(1)); command = ""; }
    else if (line[0] === "c") command = decodeLsofName(line.slice(1));
    else if (line[0] === "f") fd = line.slice(1);
    else if (line.startsWith("n/") && pid > 0) {
      if (fd === "cwd") read.add(pid);
      paths.push({ command, cwd: decodeLsofName(line.slice(1)) });
    }
  }
  return { paths, read };
}

/** The living processes of `uid` (0 = everybody's) in a `ps` listing, with their names; a zombie or an exiting one works nowhere. */
function livingPids(ps: string, uid: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of ps.split("\n")) {
    const [pid, owner, state, ...name] = line.trim().split(/\s+/);
    if (pid && state && !/[ZE]/.test(state) && (uid === 0 || Number(owner) === uid)) out.set(Number(pid), name.join(" "));
  }
  return out;
}

async function readWithLsof(run: Run, uid: number, files: boolean): Promise<ProcessRead> {
  const before = await run(PS);
  const list = await run(files ? LSOF_ALL : LSOF);
  const after = await run(PS);
  // lsof exits 1 with a good answer when it could not look into some process: the count below judges it.
  if (!before || !after || before.exitCode !== 0 || after.exitCode !== 0) return { unread: "ps" };
  if (!list || (list.exitCode !== 0 && list.exitCode !== 1)) return { unread: "lsof" };
  const cwds = files ? null : parseLsofCwds(list.text);
  const all = files ? parseLsofPaths(list.text) : null;
  const named = (pid: number) => cwds?.has(pid) || all?.read.has(pid);
  const still = livingPids(after.text, uid);
  // Alive on both sides of the read and not in it: the read is partial.
  const lived = [...livingPids(before.text, uid)].filter(([pid]) => still.has(pid));
  if (lived.length === 0) return { unread: "ps" };
  const missing = lived.find(([pid]) => !named(pid));
  if (!missing) return all ? all.paths : [...cwds!.values()];
  return { unread: missing[1] || "lsof", detail: `pid ${missing[0]} not named by lsof` };
}

/** A process of ours whose directory the system refused; `start` tells it from a later one with the same pid. */
interface Refused { pid: string; start: string; comm: string; code: string; status: string }
type Look = ProcessCwd | Refused | null;

const field = (status: string, name: string) => status.match(new RegExp(`^${name}:\\s*(.*)$`, "m"))?.[1] ?? "?";

/** One look at one process: where it works, null (ended, a zombie, or not ours to see), or refused. */
async function look(proc: string, pid: string, uid: number): Promise<Look> {
  const text = (name: string) => readFile(`${proc}/${pid}/${name}`, "utf8").catch(() => "");
  try {
    const cwd = await readlink(`${proc}/${pid}/cwd`);
    return { cwd, command: (await text("comm")).trim() };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "?";
    if (code === "ENOENT" || code === "ESRCH") return null;
    // A process that hides from its own user (`sd-pam`, `ssh-agent`) is always there: same limit as other users'.
    // Its links belong to root, while `/proc/<pid>` itself keeps saying the user: ask the link.
    const owner = await lstat(`${proc}/${pid}/cwd`).then((s) => s.uid, () => null);
    if (owner !== uid && uid !== 0) return null;
    const [comm, stat, status] = await Promise.all([text("comm"), text("stat"), text("status")]);
    return { pid, code, status, comm: comm.trim() || "senza nome", start: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "?" };
  }
}

/**
 * The user's own systemd manager (`systemd --user`, child of pid 1) holds a
 * privilege we lack (CAP_WAKE_ALARM), so the system refuses its directory for as
 * long as the session lasts: counted as a hole, nothing would ever be freed on
 * such a Linux. Only that process: any other one with more privileges than ours
 * may well work in a folder, and keeps it.
 */
function isSessionManager(p: Refused, reader: string): boolean {
  if (p.comm !== "systemd" || field(p.status, "PPid") !== "1") return false;
  const [theirs, ours] = [field(p.status, "CapPrm"), field(reader, "CapPrm")];
  if (![theirs, ours].every((caps) => /^[0-9a-f]+$/i.test(caps))) return false;
  return (BigInt(`0x${theirs}`) & ~BigInt(`0x${ours}`)) !== 0n;
}

/** What one process of ours holds open besides its directory. A descriptor that closed meanwhile is nobody's. */
async function openFiles(proc: string, pid: string, command: string): Promise<ProcessCwd[]> {
  const descriptors = await readdir(`${proc}/${pid}/fd`).catch(() => [] as string[]);
  const links = await Promise.all([`${proc}/${pid}/exe`, ...descriptors.map((n) => `${proc}/${pid}/fd/${n}`)].map((l) => readlink(l).catch(() => "")));
  return links.filter((l) => l.startsWith("/")).map((cwd) => ({ command, cwd }));
}

/** The same process must be refused this many times, a pause apart, to be a hole; a reused pid starts over. */
const LOOKS = 3;
const MAX_LOOKS = 9;
const LOOK_PAUSE_MS = 100;

async function readProc(proc: string, uid: number, pause: () => Promise<unknown>, files: boolean): Promise<ProcessRead> {
  const pids = (await readdir(proc)).filter((n) => /^\d+$/.test(n));
  const seen: ProcessCwd[] = [];
  if (files) {
    const nameOf = (pid: string) => readFile(`${proc}/${pid}/comm`, "utf8").then((t) => t.trim(), () => "");
    for (const held of await Promise.all(pids.map(async (pid) => openFiles(proc, pid, await nameOf(pid))))) seen.push(...held);
  }
  const heldOpen = seen.length;
  let waiting: Array<{ p: Refused; looks: number }> = [];
  const reader = await readFile(`${proc}/self/status`, "utf8").catch(() => "");
  const sort = (found: Look, before?: { p: Refused; looks: number }) => {
    if (!found) return;
    if ("cwd" in found) seen.push(found);
    else if (!isSessionManager(found, reader)) waiting.push({ p: found, looks: before?.p.start === found.start ? before.looks + 1 : 1 });
  };
  for (const found of await Promise.all(pids.map((pid) => look(proc, pid, uid)))) sort(found);
  for (let n = 1; n < MAX_LOOKS && waiting.some((w) => w.looks < LOOKS); n++) {
    await pause();
    const again = waiting;
    waiting = [];
    const found = await Promise.all(again.map((w) => look(proc, w.p.pid, uid)));
    found.forEach((f, i) => sort(f, again[i]));
  }
  if (waiting.length > 0) {
    // Never the arguments: they carry secrets.
    const facts = (p: Refused) => ["State", "PPid", "Uid", "CapPrm"].map((f) => `${f}=${field(p.status, f).replace(/\s+/g, " ")}`).join(" ");
    return {
      unread: `${waiting[0]!.p.comm}: ${waiting[0]!.p.code}`,
      detail: `${waiting.map(({ p, looks }) => `${p.comm} ${p.code} pid ${p.pid} start ${p.start} looks ${looks} ${facts(p)}`).join(" | ")}; reader CapPrm=${field(reader, "CapPrm")}`,
    };
  }
  return seen.length > heldOpen ? seen : { unread: proc };
}

export interface ReadProcessCwdsOptions { platform?: NodeJS.Platform; run?: Run; uid?: number; proc?: string; pause?: () => Promise<unknown>; /** Also every file a process holds open, whatever directory it works in: one entry per path, in `cwd`. */ files?: boolean }

export async function readProcessCwds(opts: ReadProcessCwdsOptions = {}): Promise<ProcessRead> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return { unread: "Windows" };
  const uid = opts.uid ?? process.geteuid?.() ?? -1;
  const run: Run = opts.run ?? ((argv) => captureWithDeadline(argv, DEADLINE_MS));
  const once = async (): Promise<ProcessRead> => {
    const read = await (platform === "linux" ? readProc(opts.proc ?? "/proc", uid, opts.pause ?? (() => Bun.sleep(LOOK_PAUSE_MS)), opts.files === true) : readWithLsof(run, uid, opts.files === true))
      .catch((err: NodeJS.ErrnoException): ProcessRead => ({ unread: err.code ?? err.name }));
    if ("unread" in read) console.warn(`[process-cwds] partial read, ${read.unread}: ${read.detail ?? "no detail"}`);
    return read;
  };
  // A process caught between two states makes one lsof partial: a second look tells it from a real hole.
  const first = await once();
  return "unread" in first && platform !== "linux" ? once() : first;
}
