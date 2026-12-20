/**
 * Channels service dev profile: test binaries stay small on the node disk.
 * @covers SYSTEM-DISK-04
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const manifestText = readFileSync(join(import.meta.dir, "..", "..", "services", "channels", "Cargo.toml"), "utf8");

/** Body of a `[section]` up to the next section header. */
function section(name: string): string {
  const start = manifestText.indexOf(`\n[${name}]`);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = manifestText.slice(start + name.length + 3);
  const next = rest.search(/^\[/m);
  return next < 0 ? rest : rest.slice(0, next);
}

test("dev profile keeps line tables only, so panics keep file:line", () => {
  expect(section("profile.dev")).toMatch(/^debug\s*=\s*"line-tables-only"/m);
});

test("dependencies carry no debug info", () => {
  expect(section('profile.dev.package."*"')).toMatch(/^debug\s*=\s*false/m);
});
