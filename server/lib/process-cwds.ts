/**
 * WHERE EVERY PROCESS OF THE MACHINE WORKS, in one read, off the event loop.
 *
 * `unread` = the list could not be read, or is known to be partial, and who made
 * it so. It is never "nobody": the caller deletes folders, so the two must not
 * look alike.
 *
 *   macOS    one `lsof -d cwd`, checked against `ps`: a live process of ours that
 *            lsof did not name makes the answer partial.
 *   Linux    `/proc/<pid>/cwd`; one of ours that cannot be read makes it partial.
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

/** The living processes of `uid` (0 = everybody's) in a `ps` listing, with their names; a zombie or an exiting one works nowhere. */
function livingPids(ps: string, uid: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of ps.split("\n")) {
    const [pid, owner, state, ...name] = line.trim().split(/\s+/);
    if (pid && state && !/[ZE]/.test(state) && (uid === 0 || Number(owner) === uid)) out.set(Number(pid), name.join(" "));
  }
  return out;
}

async function readWithLsof(run: Run, uid: number): Promise<ProcessRead> {
  const before = await run(PS);
  const list = await run(LSOF);
  const after = await run(PS);
  // lsof exits 1 with a good answer when it could not look into some process: the count below judges it.
  if (!before || !after || before.exitCode !== 0 || after.exitCode !== 0) return { unread: "ps" };
  if (!list || (list.exitCode !== 0 && list.exitCode !== 1)) return { unread: "lsof" };
  const found = parseLsofCwds(list.text);
  const still = livingPids(after.text, uid);
  // Alive on both sides of the read and not in it: the read is partial.
  const lived = [...livingPids(before.text, uid)].filter(([pid]) => still.has(pid));
  if (lived.length === 0) return { unread: "ps" };
  const missing = lived.find(([pid]) => !found.has(pid));
  if (!missing) return [...found.values()];
  return { unread: missing[1] || "lsof", detail: `pid ${missing[0]} not named by lsof` };
}

/** Everything the system tells everybody about a process whose directory it refuses. Never its arguments: they carry secrets. */
async function describeUnread(proc: string, pid: string, code: string): Promise<UnreadProcesses> {
  const text = (path: string) => readFile(`${proc}/${path}`, "utf8").catch(() => "");
  const [comm, status, stat, label, uptime, self] = await Promise.all(
    [`${pid}/comm`, `${pid}/status`, `${pid}/stat`, `${pid}/attr/current`, "uptime", "self/status"].map(text));
  const field = (from: string, name: string) => from.match(new RegExp(`^${name}:\\s*(.*)$`, "m"))?.[1] ?? "?";
  const start = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  const parent = (await text(`${field(status, "PPid")}/comm`)).trim();
  const facts = ["State", "Uid", "CapPrm", "CapEff", "CapAmb", "NoNewPrivs", "Seccomp"].map((f) => `${f}=${field(status, f).replace(/\s+/g, " ")}`);
  return {
    unread: `${comm.trim() || "senza nome"}: ${code}`,
    detail: `pid ${pid}, start ${start}, age ${Math.round(Number(uptime.split(" ")[0]) - start / 100)} s, parent ${parent || "?"}, ${facts.join(" ")}, label ${label.replace(/\0/g, "").trim() || "none"}; reader CapPrm=${field(self, "CapPrm")}`,
  };
}

async function readProc(proc: string, uid: number): Promise<ProcessRead> {
  const pids = (await readdir(proc)).filter((n) => /^\d+$/.test(n));
  const holes: UnreadProcesses[] = [];
  const found = await Promise.all(pids.map(async (pid): Promise<ProcessCwd | null> => {
    try {
      const cwd = await readlink(`${proc}/${pid}/cwd`);
      return { cwd, command: (await readFile(`${proc}/${pid}/comm`, "utf8").catch(() => "")).trim() };
    } catch (err) {
      // ENOENT and ESRCH: it ended meanwhile, or it is a zombie.
      const code = (err as NodeJS.ErrnoException).code ?? "?";
      if (code === "ENOENT" || code === "ESRCH") return null;
      // A process that hides from its own user (`sd-pam`, `ssh-agent`) is always there: same limit as above.
      // Its links belong to root, while `/proc/<pid>` itself keeps saying the user: ask the link.
      const owner = await lstat(`${proc}/${pid}/cwd`).then((s) => s.uid, () => null);
      if (owner === uid || uid === 0) holes.push(await describeUnread(proc, pid, code));
      return null;
    }
  }));
  if (holes.length > 0) return { unread: holes[0]!.unread, detail: holes.map((h) => `${h.unread} (${h.detail})`).join(" | ") };
  const seen = found.filter((p): p is ProcessCwd => p !== null);
  return seen.length > 0 ? seen : { unread: proc };
}

export interface ReadProcessCwdsOptions { platform?: NodeJS.Platform; run?: Run; uid?: number; proc?: string }

export async function readProcessCwds(opts: ReadProcessCwdsOptions = {}): Promise<ProcessRead> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return { unread: "Windows" };
  const uid = opts.uid ?? process.geteuid?.() ?? -1;
  const run: Run = opts.run ?? ((argv) => captureWithDeadline(argv, DEADLINE_MS));
  const once = async (): Promise<ProcessRead> => {
    const read = await (platform === "linux" ? readProc(opts.proc ?? "/proc", uid) : readWithLsof(run, uid))
      .catch((err: NodeJS.ErrnoException): ProcessRead => ({ unread: err.code ?? err.name }));
    if ("unread" in read) console.warn(`[process-cwds] partial read, ${read.unread}: ${read.detail ?? "no detail"}`);
    return read;
  };
  // A process caught between two states makes one read partial: a second look tells it from a real hole.
  const first = await once();
  return "unread" in first ? once() : first;
}
