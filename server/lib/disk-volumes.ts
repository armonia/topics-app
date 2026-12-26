/** The disks of this machine, with how much of each is used. */
import { readdirSync, readFileSync, statfsSync, statSync } from "node:fs";

export interface VolumeNow { mount: string; totalBytes: number; freeBytes: number; usedBytes: number }

/** Filesystems that hold a person's data: the rest of `/proc/mounts` is kernel bookkeeping and packaged images. */
const LINUX_DISKS = /^(ext[234]|btrfs|xfs|f2fs|zfs|bcachefs|ntfs3?|fuseblk|exfat|vfat)$/;

function reading(mount: string): VolumeNow | null {
  try {
    const s = statfsSync(mount);
    const block = Number(s.bsize);
    const totalBytes = block * Number(s.blocks);
    if (!(totalBytes > 0)) return null;
    return { mount, totalBytes, freeBytes: block * Number(s.bavail), usedBytes: block * (Number(s.blocks) - Number(s.bfree)) };
  } catch { return null; }
}

function mounts(): string[] {
  if (process.platform === "win32") return [..."CDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`);
  if (process.platform === "darwin") {
    let others: string[] = [];
    try {
      const boot = statSync("/").dev;
      others = readdirSync("/Volumes", { withFileTypes: true })
        // The boot volume appears here as a link: only real mounts are another disk.
        .filter((e) => e.isDirectory() && statSync(`/Volumes/${e.name}`).dev !== boot)
        .map((e) => `/Volumes/${e.name}`);
    } catch { /* the boot volume alone */ }
    return ["/", ...others];
  }
  try {
    const devices = new Set<string>();
    const found = ["/"];
    for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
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
  } catch { return ["/"]; }
}

export function readVolumes(): VolumeNow[] {
  return mounts().map(reading).filter((v) => v !== null);
}
