/**
 * WHO LISTENS AND WHO IS CONNECTED, from one `lsof` reading: what the closing of
 * unused previews decides on (`services/preview-idle.ts`, `lib/chat-leftover-previews.ts`).
 */
import { captureWithDeadline } from "./bounded-capture";

export interface TcpTable {
  /** Listening sockets: one per pid and port. */
  listeners: { pid: number; port: number }[];
  /** Established sockets, one per end: `local` port of the process, `remote` the other side. */
  established: { pid: number; local: number; remote: number }[];
}

/** Parses `lsof -nP -iTCP -FpnT`. Pure. */
export function parseLsofTcp(out: string): TcpTable {
  const table: TcpTable = { listeners: [], established: [] };
  let pid = 0;
  let name = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) name = line.slice(1);
    else if (line === "TST=LISTEN") {
      const port = Number(name.slice(name.lastIndexOf(":") + 1));
      if (pid > 0 && port > 0) table.listeners.push({ pid, port });
    } else if (line === "TST=ESTABLISHED") {
      const [a, b] = name.split("->");
      const local = Number(a?.slice(a.lastIndexOf(":") + 1));
      const remote = Number(b?.slice(b.lastIndexOf(":") + 1));
      if (pid > 0 && local > 0 && remote > 0) table.established.push({ pid, local, remote });
    }
  }
  return table;
}

/** Somebody else is connected to `port`: this server's own probes do not count. */
export function hasVisitor(table: TcpTable, port: number, selfPid: number = process.pid): boolean {
  const own = new Set(table.established.filter((c) => c.pid === selfPid && c.remote === port).map((c) => c.local));
  return table.established.some((c) => c.pid !== selfPid && c.local === port && !own.has(c.remote));
}

/** `null` when it could not be read, which is never the same as "nobody is connected". */
export async function readTcpTable(timeoutMs = 4_000): Promise<TcpTable | null> {
  if (process.platform === "win32") return null;
  const lsof = Bun.which("lsof") ?? "/usr/sbin/lsof";
  const capture = await captureWithDeadline([lsof, "-nP", "-iTCP", "-FpnT"], timeoutMs);
  // Exit 1 is lsof's "nothing matched"; an empty answer with it is a real empty table.
  if (capture === null || (capture.exitCode !== 0 && capture.exitCode !== 1)) return null;
  return parseLsofTcp(capture.text);
}
