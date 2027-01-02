/**
 * What takes the space of each disk of each machine: the last saved measure.
 * Sizes are bytes on disk, with data shared between files counted once.
 */

export interface DiskFolder {
  path: string;
  name: string;
  /** Null: could not be read. Never zero for that. */
  bytes: number | null;
  /** What removing it gives back for certain. */
  reclaimBytes: number | null;
  /** Folders inside it that could not be read: when above zero, `bytes` is a floor. */
  unreadable: number;
  measuredAt: string;
  children: DiskFolder[];
  /** What is in the folder beyond `children`: how many files and folders, and their weight. */
  rest?: { count: number; bytes: number };
}

export interface DiskUseSlice {
  use: string;
  /** Null: none of its folders could be read. */
  bytes: number | null;
  /** Some of it could not be read: `bytes` is a floor. */
  partial: boolean;
  folders: DiskFolder[];
}

export interface DiskVolume {
  mount: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  uses: DiskUseSlice[];
  /** Used space no measured folder explains. */
  unmeasuredBytes: number;
  /** Above zero when the folders add up to more than the disk uses: shared data was counted twice. */
  overcountBytes: number;
  /** Change of the used space over `sinceHours`; null without an earlier reading. */
  grownBytes: number | null;
  /** The part of that change no measured folder explains. */
  unmeasuredGrownBytes: number | null;
  sinceHours: number | null;
}

/** Who wrote under a folder, when it can be told from what Topics knows. */
export interface DiskWriter {
  project?: string;
  card?: { id: string; title: string };
  chat?: { id: string; name: string };
}

export interface DiskGrowth {
  path: string;
  use: string;
  bytes: number;
  sinceHours: number;
  writer: DiskWriter | null;
}

export interface DiskMap {
  /** False when this machine has no scanner: the folders are not measured. */
  scanner: boolean;
  measuring: boolean;
  /** A round is under way and waits for the computer to cool down. */
  paused: boolean;
  /** When the last whole round ended. */
  measuredAt: string | null;
  volumes: DiskVolume[];
  growth: DiskGrowth[];
  /** Only while measuring: the folders of this round read so far, out of all it weighs. */
  progress?: { read: number; total: number };
}

/** Another machine's map, as it last sent it. */
export interface DiskPeer {
  machineId: string;
  name: string;
  /** `unsupported`: an older build. `waiting`: not asked yet. */
  state: "ok" | "unsupported" | "unreachable" | "waiting";
  fetchedAt: string | null;
  map: DiskMap | null;
}

/** A cache or Topics folder of `server/lib/disk-space-entries.ts`, as `GET /api/disk-space` lists it. */
export interface DiskEntry {
  id: string;
  label: string;
  effect: "redownload" | "rebuild" | "none" | "trash";
  command: string | null;
  shownOnly: string | null;
  bytes: number | null;
  measuredAt: string | null;
}

/** What the screen reads from `GET /api/disk-space`. */
export interface DiskSpaceState {
  measuring: boolean;
  entries: DiskEntry[];
}

/** What the screen reads from `GET /api/disk-space/machines`. */
export interface DiskMachines {
  map: DiskMap;
  peers: DiskPeer[];
}
