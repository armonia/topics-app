/**
 * The text of what the person's machine starts on its own (macOS LaunchAgents,
 * the scheduled jobs of the channel engine): a file named there is used outside
 * Topics, and "delete forever" leaves it. A machine without them has none.
 *
 * Same rules in `native/server-chat-api/src/deletion/startup.rs`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const decodeXml = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (all, e: string) => {
    if (e[0] !== "#") return ENTITIES[e]!;
    const code = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

/** UTF-16 big endian from `offset`: how a binary plist stores a string with an accented letter. */
function utf16be(bytes: Buffer, offset: number): string {
  const even = Buffer.from(bytes.subarray(offset, offset + ((bytes.length - offset) & ~1)));
  return even.swap16().toString("utf16le");
}

/** Every reading of every property list in `dir`. An unreadable one throws: in doubt nothing goes. */
export function startupTexts(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.filter((n) => n.endsWith(".plist")).flatMap((name) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, name));
    } catch (err) {
      // A link to nowhere starts nothing.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const text = decodeXml(bytes.toString("utf8"));
    return bytes.subarray(0, 6).toString("latin1") === "bplist" ? [text, utf16be(bytes, 0), utf16be(bytes, 1)] : [text];
  });
}

/**
 * The scheduled jobs of the channel engine whose home is `home`, paused ones too.
 * The engine runs its last good copy when it refuses `jobs.json`, so both count.
 * A file that is there and cannot be read as a list throws: in doubt nothing goes.
 */
export function channelJobTexts(home: string): string[] {
  return ["jobs.json", "jobs.last-good.json"].flatMap((name) => {
    const path = join(home, name);
    let jobs: unknown;
    try {
      jobs = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error(`${path}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (!Array.isArray(jobs)) throw new Error(`${path}: not a list of jobs`);
    // Written again: no character is left behind a \u escape.
    return [JSON.stringify(jobs)];
  });
}
