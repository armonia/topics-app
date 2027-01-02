/**
 * Every regular file under a folder, at any depth. A link is never followed,
 * to a file or to a folder: what it points at lives somewhere else, and a job
 * that expires or rewrites "its" files must not reach it. Measured on
 * 2027-01-01: a walk that followed links went from the attachments into an
 * archive and into another project's `node_modules`, and emptied both.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

function entriesOf(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function walkFiles(dir: string): string[] {
  return entriesOf(dir).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walkFiles(path);
    return entry.isFile() ? [path] : [];
  });
}
