import { copyFileSync, linkSync, lstatSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { ensurePrivateDir, INCOMING_DIR, isSafeBundleName, sha256File, stagedPath, type ManifestFile } from "./primary-switch";

/**
 * Files copied ahead of a switch, with the primary unchanged. Same layout as the
 * staging folder (bundle name below it), but it survives `discardIncoming`: the
 * receiver only reads these files until a commit adopts the ones whose size and
 * hash match the manifest. Nothing here is ever restored by itself.
 */
export const PRECOPY_DIR = "primary-precopy";
function precopyPath(stateDir: string, name: string): string {
  return join(stateDir, PRECOPY_DIR, ...name.split("/"));
}

/** True when the pre-copied file is a regular file with this size and hash (a link or a short file never is). */
export async function precopyMatches(stateDir: string, f: ManifestFile): Promise<boolean> {
  if (!isSafeBundleName(f.name)) return false;
  const path = precopyPath(stateDir, f.name);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size !== f.size) return false;
  } catch {
    return false;
  }
  return (await sha256File(path)) === f.sha256;
}

/** The names among `files` the receiver already holds pre-copied, verified by size then hash. */
export async function namesAlreadyCopied(stateDir: string, files: readonly ManifestFile[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) if (await precopyMatches(stateDir, f)) out.push(f.name);
  return out;
}

/** Makes a verified pre-copied file part of the staging folder: a hard link when possible, else a copy. */
export function adoptPrecopy(stateDir: string, name: string): void {
  const to = stagedPath(stateDir, name);
  ensurePrivateDir(join(stateDir, INCOMING_DIR));
  ensurePrivateDir(dirname(to));
  rmSync(to, { force: true });
  try {
    linkSync(precopyPath(stateDir, name), to);
  } catch {
    copyFileSync(precopyPath(stateDir, name), to);
  }
}

