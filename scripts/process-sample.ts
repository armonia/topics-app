/**
 * What a process that stopped answering is doing, saved before it is killed:
 * afterwards nothing can tell. macOS only (`sample`).
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The file written in `dir`, or `null` where it cannot be taken. Every step has a limit that grows with `seconds`. */
export function sampleProcess(pid: number, dir: string, seconds: number): string | null {
  if (process.platform !== "darwin") return null;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `sample-${new Date().toISOString().replace(/[:.]/g, "-")}-pid${pid}.txt`);
  const read = (cmd: string, args: string[], limit = seconds) =>
    String(spawnSync(cmd, args, { encoding: "utf8", timeout: limit * 1000 }).stdout ?? "");
  // Header: process state (U = waiting in the kernel), the Mac's own memory and load (a Mac short of memory
  // freezes a healthy process) and network mounts, the usual causes of a frozen loop.
  const ps = read("/bin/ps", ["-o", "pid,stat,etime,time,%cpu,rss,command", "-p", String(pid)]);
  const machine = read("/usr/sbin/sysctl", ["vm.swapusage", "vm.loadavg", "kern.memorystatus_vm_pressure_level"]);
  const mounts = read("/sbin/mount", []).split("\n").filter((l) => !l.startsWith("/dev")).join("\n");
  const files = read("/usr/sbin/lsof", ["-nP", "-p", String(pid)], seconds * 3);
  writeFileSync(path, `# ps\n${ps}\n# machine\n${machine}\n# mounts outside /dev\n${mounts}\n# open files\n${files}\n\n`);
  spawnSync("/usr/bin/sample", [String(pid), String(seconds), "-mayDie", "-file", `${path}.sample`], { stdio: "ignore", timeout: seconds * 7000 });
  if (existsSync(`${path}.sample`)) {
    appendFileSync(path, readFileSync(`${path}.sample`, "utf8"));
    unlinkSync(`${path}.sample`);
  }
  return path;
}
