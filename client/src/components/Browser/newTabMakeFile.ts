import { ApiError, filesApi } from '../../lib/api';

/**
 * Writes a file of a project and returns its path inside it, or `null` when it
 * could not be written. A name already taken is returned as it is, never
 * overwritten; a file with content takes the next free name instead.
 */
export async function writeNewTabFile(root: string, name: string, content?: string): Promise<string | null> {
  let path = name;
  for (let n = 2; ; n++) {
    try {
      await filesApi.create(`${root}/${path}`);
      if (content !== undefined) await filesApi.save(`${root}/${path}`, content);
      return path;
    } catch (e) {
      const taken = e instanceof ApiError && e.status === 409;
      if (taken && content === undefined) return path;
      if (!taken || n > 20) return null;
      path = name.replace(/(\.[^.]+)$/, `-${n}$1`);
    }
  }
}
