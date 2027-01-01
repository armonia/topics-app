/**
 * THE SYSTEM'S SQLITE, AS OLD MACS HAVE IT. The app opens WebKit's own file with the
 * SQLite macOS ships, so the library must ask only for functions that one has. From
 * rusqlite 0.41 the default bindings start at SQLite 3.45 and `busy_timeout` calls
 * `sqlite3_set_clientdata` (3.44); macOS 15 ships 3.43. The release did not link on
 * 01/01/2027, and nothing before it said so: the other checks run on a newer Mac.
 *
 * @covers RELEASE-07
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const lock = readFileSync(join(import.meta.dir, "../../desktop-tauri/src-tauri/Cargo.lock"), "utf8");
const version = (name: string) => lock.match(new RegExp(`name = "${name}"\\nversion = "(\\d+)\\.(\\d+)`))?.slice(1).map(Number);

test("the desktop app asks macOS for no SQLite function newer than the one it ships", () => {
  const [major, minor] = version("rusqlite") ?? [];
  expect(major).toBe(0);
  expect(minor).toBeLessThanOrEqual(40);
});
