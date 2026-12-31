import { rmSync } from "node:fs";
import type { TrashResult } from "../../scripts/lib/git/trash";

/** A Trash for the tests of the cleanup: the folder leaves its place and never reaches the Trash of whoever runs them. */
export const fakeTrash = async (path: string): Promise<TrashResult> => {
  rmSync(path, { recursive: true, force: true });
  return { ok: true, via: "manual" };
};
