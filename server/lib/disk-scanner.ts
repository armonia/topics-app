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
 * What an earlier call of a round counted is not counted again by a later one.
 * A watching session is kept from round to round and reads only what changed.
 */
export interface ScanSession {
  /** `closed`: folders not to enter, said as unreadable; a path, or `*suffix` of a name. */
  /** Follows changes under these folders and no other; returns how many trees are watched. */
  watch: (roots: string[]) => number;
  /** Takes in what changed since the last round. No scan may be running. */
  beginRound: () => void;
  /** The next round reads everything again. */
  forget: () => void;
  /** Folders read from the disk in this round, and folders taken from an earlier one. */
  round: () => { listed: number; reused: number };
  /** Reads the tree for about `millis`; true once it is all read and `scan` only has to add up. */
  read: (root: string, exclude: string[], closed: string[], depth: number, top: number, millis: number) => Promise<boolean>;
  scan: (root: string, exclude: string[], closed: string[], depth: number, top: number) => Promise<ScannedNode | null>;
}

export type NewScanSession = () => ScanSession;

export function diskScanner(): NewScanSession | null {
  const Session = loadNativeModule()?.DiskScanSession;
  return Session ? () => new Session() : null;
}
