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
}

/** One round: what an earlier call counted is not counted again by a later one. */
export interface ScanSession {
  /** `closed`: folders not to enter, said as unreadable; a path, or `*suffix` of a name. */
  scan: (root: string, exclude: string[], closed: string[], depth: number, top: number) => Promise<ScannedNode | null>;
}

export type NewScanSession = () => ScanSession;

export function diskScanner(): NewScanSession | null {
  const Session = loadNativeModule()?.DiskScanSession;
  return Session ? () => new Session() : null;
}
