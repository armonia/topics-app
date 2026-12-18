/**
 * The data directory of a card preview's isolated server, reset on every start.
 *
 * A preview port is reused by every card that previews on it, and the folder
 * under `/tmp/topics-preview-<port>` survived between them. A database left by
 * a branch with other migrations then made the next server fail on boot
 * («duplicate column name»): the preview shows the UI, so a card looked broken
 * for a reason that had nothing to do with it. The seed (`preview-seed.ts`)
 * fills the example data again on every start, so nothing is lost by starting
 * from an empty database. The client bundle is not here: it stays cached.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";

/** Removes the previous run's database and returns the directory the new server uses. */
export function freshPreviewDataDir(root: string): string {
  const dataDir = join(root, "data");
  rmSync(dataDir, { recursive: true, force: true });
  return dataDir;
}
