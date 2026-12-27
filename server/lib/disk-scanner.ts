/** The Rust scanner of `native/disk`, as the server calls it. Null where the native module is not built. */
import { loadNativeModule } from "./native-addon";

export interface ScannedNode {
  name: string;
  dir: boolean;
  bytes: number;
  reclaim: number;
  files: number;
  unreadable: number;
  children: ScannedNode[];
  /** How many files and folders are not among `children`, and what they weigh. */
  restCount?: number;
  restBytes?: number;
}

/**
 * One scan of the Rust module. What an earlier call counted is not counted again
 * by a later one.
 */
export interface NativeScanSession {
  /** Before the first folder of a round; with `keep`, folders no change touched are not read again. */
  beginRound: (keep: DiskKeep | null) => void;
  /** Folders read from the disk in this round, and folders taken from an earlier one. */
  round: () => { listed: number; reused: number };
  /** `closed`: folders not to enter, said as unreadable; a path, or `*suffix` of a name. */
  /** Reads the tree for about `millis`; true once it is all read. */
  read: (root: string, exclude: string[], closed: string[], depth: number, top: number, millis: number) => Promise<boolean>;
  scan: (root: string, exclude: string[], closed: string[], depth: number, top: number) => Promise<ScannedNode | null>;
}

/** Where a round keeps what each folder held, the changes since then and what was watched all along. */
export interface DiskKeep {
  dir: string;
  changes: string;
  watched: string[];
}

/** Writes down what changes under the folders it follows. */
export interface NativeDiskWatch {
  /** Follows these folders and no other; returns those it covers. */
  follow: (roots: string[]) => string[];
  /** The changes so far, as a file for one round. */
  handOver: () => string;
  /** That round finished. */
  usedUp: () => void;
  /** Drops what was kept of every folder. */
  forget: () => void;
}

/** The scan the measure of the disks works with, round after round. */
export interface ScanSession {
  /** Follows changes under these folders and no other; returns how many are covered. */
  watch: (roots: string[]) => number;
  /** The next round reads everything again. */
  forget: () => void;
  /** Before the first folder of a round. No scan may be running. */
  beginRound: () => void;
  round: NativeScanSession["round"];
  read: NativeScanSession["read"];
  scan: NativeScanSession["scan"];
  /** After the last folder of a round, or where it was stopped. */
  end?: (completed: boolean) => void;
}

export type NewScanSession = () => ScanSession;

/** A scan inside this process, for one folder asked on its own. */
export function diskScanner(): (() => NativeScanSession) | null {
  const Session = loadNativeModule()?.DiskScanSession;
  return Session ? () => new Session() : null;
}
