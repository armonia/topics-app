/**
 * Opens the channel service's own file to read it, never to write.
 *
 * The file is in WAL mode. A service that stops cleanly takes `-wal` and `-shm`
 * with it, and a read-only connection cannot make them again: SQLite answers
 * «unable to open database file» on a file that is whole. With both gone nobody
 * has it open, so it is read as it stands (`immutable`).
 */
import { constants, Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

const untouched = (path: string) => new Database(`${pathToFileURL(path).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
const atWork = (path: string) => existsSync(`${path}-wal`) || existsSync(`${path}-shm`);

export function openChannelsDb(path: string): Database {
  // Asked first: some builds of SQLite do make the two files again, beside a service that is stopped.
  if (existsSync(path) && !atWork(path)) return untouched(path);
  const live = new Database(path, { readonly: true });
  try {
    // The failure comes with the first read, not with the opening.
    live.query("SELECT count(*) FROM sqlite_master").get();
    return live;
  } catch (error) {
    live.close();
    if (atWork(path)) throw error;
    return untouched(path);
  }
}
