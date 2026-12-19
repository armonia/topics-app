/**
 * THE DISK A NODE REPORTS IS THE DISK ITS WORKTREES ARE BORN ON, not its home.
 *
 * Seen on 18/12 on a Windows node: the heartbeat and the disk floor read the
 * home volume (16 GB free) while the card worktrees lived on another volume
 * (12.7 GB free, 97-98% full). The node kept taking cards while the volume that
 * every new card fills ran out, and a worktree failed to materialise twice.
 *
 * So the reading is taken on the node's worktree roots (from its own
 * configuration: env, setting or default, see `worktree-root.ts`), never on a
 * hard-wired path. When the roots sit on more than one volume, the FULLEST one
 * (least free GB) is the reading: that is the one that runs out first.
 */
import { statfsSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** The `statfs` fields the reading uses: the real `StatsFs` satisfies it. */
export interface DiskStat { bsize: number | bigint; bavail: number | bigint; blocks: number | bigint }
export type StatFs = (path: string) => DiskStat;

export interface VolumeReading {
  /** The root the reading was asked for. */
  root: string;
  freeGb: number;
  /** Used percent of that volume, `null` when the volume reports no size. */
  pct: number | null;
}

/**
 * One volume, read at `path` or, when `path` does not exist yet (a root not
 * created before the first card), at its nearest existing ancestor: the folder
 * will be born on that volume. `null` when nothing up to the filesystem root can
 * be read: "not measured", never zero.
 */
export function readVolume(path: string, stat: StatFs = statfsSync): VolumeReading | null {
  let at = resolve(path);
  for (;;) {
    try {
      const s = stat(at);
      const bsize = Number(s.bsize);
      const freeGb = (bsize * Number(s.bavail)) / 1e9;
      const total = bsize * Number(s.blocks);
      const pct = total > 0 ? Math.round(((total - Number(s.bavail) * bsize) / total) * 100) : null;
      if (!Number.isFinite(freeGb)) return null;
      return { root: path, freeGb, pct };
    } catch {
      const up = dirname(at);
      if (up === at) return null;
      at = up;
    }
  }
}

/** The fullest volume among `roots` (least free GB); `null` when none can be read. */
export function fullestWorktreeVolume(roots: readonly string[], stat: StatFs = statfsSync): VolumeReading | null {
  let fullest: VolumeReading | null = null;
  for (const root of roots) {
    const r = readVolume(root, stat);
    if (r && (fullest === null || r.freeGb < fullest.freeGb)) fullest = r;
  }
  return fullest;
}
