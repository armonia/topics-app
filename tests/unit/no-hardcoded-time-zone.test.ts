/**
 * @covers APPSET-01
 */
import { describe, test, expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * No source file decides a time zone by writing a zone name in code.
 *
 * WHY: Topics is for anyone, and the laptop that runs it crosses borders. On
 * 28/11/2026 two promises of an hour were given an hour wrong because the code
 * assumed one fixed zone while the machine was somewhere else. The zone every
 * time of day is shown in is the user's setting or, by default, the device's:
 * `deviceTimeZone()` on the server (re-read on every call, because the runtime's
 * own zone is cached for the life of the process), the browser's own zone in
 * the client. A name written by hand (`'Europe/Rome'`) silently overrides both.
 *
 * WHAT IS ALLOWED: a name in a comment (it explains, it does not decide), and a
 * name on a line, or under a line, that says `tz-fixed: <why>`: the zone of a
 * customer's calendar, of a fiscal deadline, of a text that declares its own.
 * Tests, fixtures and the UI gallery are out: different zones there are the point.
 */
const ROOT = join(import.meta.dir, "..", "..");
const ROOTS = ["server", "runtime", "shared", "client/src"];
const SKIP_DIRS = new Set(["node_modules", "tests", "test", "fixtures", "__snapshots__", "ui-gallery", ".git", "dist", "public"]);
const SOURCE = /\.(ts|tsx|js|mjs|cjs)$/;
const TEST_FILE = /(\.test\.|\.spec\.|-test\.|\.fixture\.)/;
const ZONE_NAME = /\b(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific)\/[A-Z][A-Za-z_]+(?:\/[A-Z][A-Za-z_]+)?\b/;
const COMMENT_ONLY = /^\s*(?:\/\/|\/\*|\*)/;
const MARKER = "tz-fixed:";

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files(full, out);
    else if (SOURCE.test(name) && !TEST_FILE.test(name)) out.push(full);
  }
  return out;
}

/** The lines that carry a zone name in code, without a `tz-fixed:` on them or just above. */
function handWrittenZones(source: string): { line: number; text: string }[] {
  const lines = source.split("\n");
  const found: { line: number; text: string }[] = [];
  lines.forEach((text, i) => {
    if (COMMENT_ONLY.test(text) || !ZONE_NAME.test(text)) return;
    if (text.includes(MARKER) || (i > 0 && lines[i - 1]!.includes(MARKER))) return;
    found.push({ line: i + 1, text: text.trim().slice(0, 120) });
  });
  return found;
}

describe("no zone name written by hand", () => {
  test("the scan itself: code is caught, comments and tz-fixed lines are not", () => {
    expect(handWrittenZones("const z = 'Europe/Rome';")).toHaveLength(1);
    expect(handWrittenZones("const z = { timeZone: \"America/New_York\" };")).toHaveLength(1);
    expect(handWrittenZones("// resets 3pm (Europe/Rome)")).toEqual([]);
    expect(handWrittenZones(" * a stand-up in Europe/Rome stays at 9:00")).toEqual([]);
    expect(handWrittenZones("const z = 'Europe/Rome'; // tz-fixed: clienti, fiscal deadline")).toEqual([]);
    expect(handWrittenZones("// tz-fixed: clienti, fiscal deadline\nconst z = 'Europe/Rome';")).toEqual([]);
    expect(handWrittenZones("const path = 'Europe/Rome';\nconst ok = 1; // tz-fixed: x")).toHaveLength(1);
  });

  test("server, shared and client/src carry no zone name outside comments without tz-fixed:", () => {
    const hits: string[] = [];
    for (const root of ROOTS) {
      for (const file of files(join(ROOT, root))) {
        for (const { line, text } of handWrittenZones(readFileSync(file, "utf8"))) {
          hits.push(`${relative(ROOT, file)}:${line}  ${text}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
