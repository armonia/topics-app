import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { adoptLegacyRootFile } from "./instance-files";

/** Folder below the state root that holds the server's small state files (breakers, ledgers, samples). */
export const STATE_FILES_DIR = ".state";

/**
 * Where a small state file lives: `<stateDir>/.state/<name>`, never the state root itself, which
 * under the production LaunchAgent is the checkout. A file the same name still sitting in the root
 * (a release before this one wrote it there) is moved in once; an existing new file always wins.
 */
export function stateFilePath(stateDir: string, name: string): string {
  const target = join(stateDir, STATE_FILES_DIR, name);
  try { mkdirSync(join(stateDir, STATE_FILES_DIR), { recursive: true }); } catch { /* the writer surfaces a clear error */ }
  adoptLegacyRootFile(join(stateDir, name), target);
  return target;
}
