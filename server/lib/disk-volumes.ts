/**
 * The disks of this machine, with how much of each is used.
 *
 * Nothing here blocks the server: a network disk that stopped answering has a
 * deadline, and is shown with its last reading.
 *
 * On macOS one APFS container holds several volumes (system, data, recovery) that
 * share its space: it is ONE disk.
 */
import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { spawnBounded } from "../../scripts/lib/git/bounded-spawn";

export interface VolumeNow {
  mount: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  /** Other mounts of the same disk: a folder under one of them is on this disk. */
  also?: string[];
}

export interface VolumeIo {
  platform: NodeJS.Platform;
  /** The output of a command, or null when it failed or did not answer in time. */
  run: (argv: string[], timeoutMs: number) => Promise<string | null>;
  statfs: (path: string) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;
  /** The text of `/proc/mounts`. */
  mountTable: () => string;
  timeoutMs: number;
}

const realIo: VolumeIo = {
  platform: process.platform,
  async run(argv, timeoutMs) {
    try {
      const child = spawnBounded(argv, { timeoutMs });
      const out = await new Response(child.stdout).text();
      await child.exited;
      return child.timedOut || child.exitCode !== 0 ? null : out;
    } catch { return null; }
  },
  statfs: (path) => statfs(path),
  mountTable: () => readFileSync("/proc/mounts", "utf8"),
  timeoutMs: 3_000,
};

/** Filesystems that hold a person's data: the rest of `/proc/mounts` is kernel bookkeeping and packaged images. */
const LINUX_DISKS = /^(ext[234]|btrfs|xfs|f2fs|zfs|bcachefs|ntfs3?|fuseblk|exfat|vfat)$/;

function linuxMounts(table: string): string[] {
  const devices = new Set<string>();
  const found = ["/"];
  for (const line of table.split("\n")) {
    const [device, mount, type] = line.split(" ");
    if (!device || !mount || !type || !LINUX_DISKS.test(type) || mount.startsWith("/boot")) continue;
    // The same device mounted twice is one disk.
    if (devices.has(device)) continue;
    devices.add(device);
    // `/proc/mounts` writes a space as \040.
    const path = mount.replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (path !== "/") found.push(path);
  }
  return found;
}

interface DfRow { device: string; totalBytes: number; freeBytes: number; mount: string }

/** `df -kP` on macOS. Both a device ("map auto_home") and a mount may hold spaces. */
function dfRows(out: string): DfRow[] {
  return out.split("\n").flatMap((line) => {
    const m = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\/.*)$/.exec(line);
    return m ? [{ device: m[1]!, totalBytes: Number(m[2]) * 1024, freeBytes: Number(m[4]) * 1024, mount: m[5]! }] : [];
  });
}

export function createVolumeReader(io: VolumeIo = realIo): () => Promise<VolumeNow[]> {
  const last = new Map<string, VolumeNow>();
  /** A reading still stuck is not asked for again: each one holds a thread. */
  const pending = new Map<string, Promise<VolumeNow | null>>();
  /** Which container each device is in; null when it is not APFS. */
  const containers = new Map<string, string | null>();
  let macLast: VolumeNow[] = [];

  async function within(mount: string): Promise<VolumeNow | null> {
    let asked = pending.get(mount);
    if (!asked) {
      asked = io.statfs(mount).then((s) => {
        const block = Number(s.bsize);
        const totalBytes = block * Number(s.blocks);
        const now = totalBytes > 0 ? { mount, totalBytes, freeBytes: block * Number(s.bavail), usedBytes: block * (Number(s.blocks) - Number(s.bfree)) } : null;
        if (now) last.set(mount, now);
        else last.delete(mount);
        return now;
      }, () => { last.delete(mount); return null; }).finally(() => pending.delete(mount));
      pending.set(mount, asked);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<VolumeNow | null>((resolve) => { timer = setTimeout(() => resolve(last.get(mount) ?? null), io.timeoutMs); });
    try { return await Promise.race([asked, late]); }
    finally { clearTimeout(timer); }
  }

  async function containerOf(row: DfRow): Promise<string | null | undefined> {
    if (containers.has(row.device)) return containers.get(row.device);
    const out = await io.run(["/usr/sbin/diskutil", "info", "-plist", row.mount], io.timeoutMs);
    if (out === null || !out.includes("<plist")) return undefined;
    const found = /<key>APFSContainerReference<\/key>\s*<string>([^<]+)<\/string>/.exec(out)?.[1] ?? null;
    containers.set(row.device, found);
    return found;
  }

  /** `df` alone reads every mount without waiting on any of them. */
  async function mac(): Promise<VolumeNow[]> {
    const out = await io.run(["/bin/df", "-kP"], io.timeoutMs);
    if (out === null) return macLast;
    // The boot volume first, then the shortest name: it stands for its whole disk.
    const rows = dfRows(out)
      .filter((r) => r.totalBytes > 0 && (r.mount === "/" || r.mount.startsWith("/Volumes/")))
      .sort((a, b) => a.mount.length - b.mount.length);
    const disks = new Map<string, VolumeNow>();
    for (const row of rows) {
      const number = /^\/dev\/(disk\d+)/.exec(row.device)?.[1];
      const answer = number ? await containerOf(row) : null;
      // A container is named after its disk, so a volume `diskutil` did not answer for still joins it.
      const container = answer === undefined ? number : answer;
      const key = container ? `${container}:${row.totalBytes}` : row.mount;
      const disk = disks.get(key);
      if (disk) disk.also = [...(disk.also ?? []), row.mount];
      // `Used` of one APFS volume leaves out the others: what the disk uses is all that is not available.
      else disks.set(key, { mount: row.mount, totalBytes: row.totalBytes, freeBytes: row.freeBytes, usedBytes: row.totalBytes - row.freeBytes });
    }
    macLast = [...disks.values()];
    return macLast;
  }

  return async function readVolumes(): Promise<VolumeNow[]> {
    if (io.platform === "darwin") return mac();
    let mounts = ["/"];
    if (io.platform === "win32") mounts = [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`);
    else {
      try { mounts = linuxMounts(io.mountTable()); } catch { /* the root alone */ }
    }
    return (await Promise.all(mounts.map(within))).filter((v) => v !== null);
  };
}

export const readVolumes = createVolumeReader();
