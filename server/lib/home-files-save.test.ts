/**
 * After any failure of a save the person has the old text whole or the new text
 * whole. The failures are real ones: a limit of the system on the size of a file
 * stops, or kills, the process in the middle of a write.
 *
 * @covers HOME-FILE-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performHomeOp } from "./home-files-disk";
import { exchangeIfStill, writeHomeText } from "./home-files-save";

const OLD = "old line of the letter\n".repeat(20_000);
const NEW = "NEW LINE, LONGER THAN THE ONE BEFORE\n".repeat(20_000);

let home: string;
let letter: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "topics-save-")));
  mkdirSync(join(home, "Documents"));
  letter = join(home, "Documents", "letter.txt");
  writeFileSync(letter, OLD);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const read = (path: string) => performHomeOp("text", [home, path, true]) as { ok: boolean; code?: string; value?: { content: string; version: string } };
const versionNow = (path: string): string => read(path).value!.version;

/** Which text it is, so that a failure does not print a megabyte. */
const which = (text: string | undefined): string => (text === OLD ? "old" : text === NEW ? "new" : `a mix of ${text?.length} characters`);

/** Saves in a process that may write files of 100 KB at most: past them the write fails, or the process dies. */
function saveUnderALimit(path: string, then: "fails" | "dies"): { exit: number | null; out: string } {
  const script = join(home, "save.ts");
  writeFileSync(script, `import { readFileSync } from "node:fs";
import { performHomeOp } from ${JSON.stringify(join(import.meta.dir, "home-files-disk.ts"))};
const [path, version] = process.argv.slice(2);
console.log(JSON.stringify(performHomeOp("write", [${JSON.stringify(home)}, path, ${JSON.stringify(NEW.slice(0, 37))}.repeat(20_000), version])));`);
  const child = Bun.spawnSync(["bash", "-c", `ulimit -c 0; ${then === "fails" ? "trap '' XFSZ;" : "trap - XFSZ;"} ulimit -f 100; exec "$@"`, "save", process.execPath, script, path, versionNow(path)], { env: { ...process.env, NODE_ENV: "test" } });
  return { exit: child.exitCode, out: child.stdout.toString() + child.stderr.toString() };
}

describe.skipIf(process.platform === "win32")("HOME-FILE-04: a save that fails half way", () => {
  test("no room left in the middle of the write: the old text is whole, and the answer says why", () => {
    const { out } = saveUnderALimit(letter, "fails");
    expect(out).toContain('"code":"no_space"');
    expect(which(readFileSync(letter, "utf8"))).toBe("old");
  });

  test("the process dies in the middle of the write: the old text is whole", () => {
    const { out } = saveUnderALimit(letter, "dies");
    expect(out).not.toContain('"ok":true');
    expect(which(readFileSync(letter, "utf8"))).toBe("old");
    expect(which(read(letter).value?.content)).toBe("old");
  });

  test("the same two for a file with two names", () => {
    const twin = join(home, "twin.txt");
    linkSync(letter, twin);
    for (const how of ["fails", "dies"] as const) {
      saveUnderALimit(letter, how);
      expect([how, which(read(twin).value?.content), which(readFileSync(letter, "utf8"))]).toEqual([how, "old", "old"]);
    }
    expect(statSync(letter).ino).toBe(statSync(twin).ino);
  });
});

describe("HOME-FILE-04: a file written in place, because it has two names", () => {
  let twin: string;
  const keptFor = (): string => join(home, ".topics", "unfinished-saves", `${statSync(letter).dev}-${statSync(letter).ino}`);
  beforeEach(() => { twin = join(home, "twin.txt"); linkSync(letter, twin); });

  /** The first write puts down a piece, then the disk refuses `times` writes. */
  function full(times: number): typeof writeSync {
    let calls = 0;
    return ((fd: number, bytes: Uint8Array, offset: number, length: number, position: number) => {
      calls++;
      if (calls === 1) return writeSync(fd, bytes, offset, 50_000, position);
      if (calls <= 1 + times) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return writeSync(fd, bytes, offset, length, position);
    }) as typeof writeSync;
  }

  test("the disk fills up in the middle: the old text goes back, under both names", () => {
    expect(() => writeHomeText(home, letter, letter, NEW, versionNow(letter), full(1))).toThrow("full");
    expect([which(readFileSync(twin, "utf8")), existsSync(keptFor())]).toEqual(["old", false]);
  });

  test("not even the old text fits back: it is said, and the next opening finds a whole text", () => {
    expect(() => writeHomeText(home, letter, letter, NEW, versionNow(letter), full(9))).toThrow("unfinished_save");
    expect(which(readFileSync(letter, "utf8"))).toStartWith("a mix");
    expect(read(twin).code).toBe("unfinished_save");
    expect(performHomeOp("finish", [home, twin]).ok).toBe(true);
    expect([which(read(letter).value?.content), existsSync(keptFor())]).toEqual(["new", false]);
  });

  test("killed in the middle: whoever opens it, from either name, gets a whole text", () => {
    const script = join(home, "killed.ts");
    writeFileSync(script, `import { writeSync } from "node:fs";
import { writeHomeText } from ${JSON.stringify(join(import.meta.dir, "home-files-save.ts"))};
const [path, version] = process.argv.slice(2);
writeHomeText(${JSON.stringify(home)}, path, path, "NEW LINE, LONGER THAN THE ONE BEFORE\\n".repeat(20_000), version, (fd, bytes, offset, length, position) => {
  writeSync(fd, bytes, offset, 50_000, position);
  process.kill(process.pid, "SIGKILL");
  for (;;);
});`);
    Bun.spawnSync([process.execPath, script, letter, versionNow(letter)], { env: { ...process.env, NODE_ENV: "test" } });
    expect(which(readFileSync(letter, "utf8"))).toStartWith("a mix");
    expect(read(twin).code).toBe("unfinished_save");
    expect(performHomeOp("finish", [home, twin]).ok).toBe(true);
    expect([which(read(letter).value?.content), existsSync(keptFor())]).toEqual(["new", false]);
  });

  test("killed before the file was touched: it is as it was, and what was kept goes", () => {
    mkdirSync(keptFor(), { recursive: true });
    writeFileSync(join(keptFor(), "after"), NEW.slice(0, 1_000));
    expect(performHomeOp("finish", [home, letter]).ok).toBe(true);
    expect([which(read(letter).value?.content), existsSync(keptFor())]).toEqual(["old", false]);
  });

  test("another program wrote the file after the failure: theirs stays, and the two texts are not lost", () => {
    expect(() => writeHomeText(home, letter, letter, NEW, versionNow(letter), full(9))).toThrow("unfinished_save");
    writeFileSync(letter, "written by hand\n");
    expect(performHomeOp("finish", [home, letter]).ok).toBe(true);
    expect(read(letter).value?.content).toBe("written by hand\n");
    const folder = join(home, ".topics", "unfinished-saves");
    const [kept] = readdirSync(folder);
    expect([which(readFileSync(join(folder, kept!, "before"), "utf8")), which(readFileSync(join(folder, kept!, "after"), "utf8"))]).toEqual(["old", "new"]);
  });
});

describe("HOME-FILE-04: a save that succeeds", () => {
  const save = (path: string) => performHomeOp("write", [home, path, NEW, versionNow(path)]) as { ok: boolean; value?: { version: string } };

  test("the text is new, the permissions stay, and the version answered is the one of the next save", () => {
    chmodSync(letter, 0o640);
    const mode = statSync(letter).mode;
    const { ok, value } = save(letter);
    expect([ok, which(readFileSync(letter, "utf8")), statSync(letter).mode]).toEqual([true, "new", mode]);
    expect(value!.version).toBe(versionNow(letter));
    expect(readdirSync(join(home, "Documents"))).toEqual(["letter.txt"]);
  });

  test("a file with two names stays one file with two names", () => {
    const twin = join(home, "twin.txt");
    linkSync(letter, twin);
    expect(save(letter).ok).toBe(true);
    expect([which(readFileSync(twin, "utf8")), statSync(twin).ino === statSync(letter).ino, statSync(twin).nlink]).toEqual(["new", true, 2]);
  });

  test.skipIf(process.platform !== "darwin")("the tags of the Finder, the access list and the day it was made stay", () => {
    const tag = ["com.apple.metadata:_kMDItemUserTags", "fixture-red"] as const;
    Bun.spawnSync(["xattr", "-w", ...tag, letter]);
    Bun.spawnSync(["chmod", "+a", "everyone allow read", letter]);
    const born = statSync(letter).birthtimeMs;
    expect(save(letter).ok).toBe(true);
    expect(Bun.spawnSync(["xattr", "-p", tag[0], letter]).stdout.toString().trim()).toBe(tag[1]);
    expect(Bun.spawnSync(["ls", "-le", letter]).stdout.toString()).toContain("everyone allow read");
    expect(statSync(letter).birthtimeMs).toBe(born);
  });

  test("a folder where nothing can be added still takes the save of its file", () => {
    chmodSync(join(home, "Documents"), 0o555);
    try {
      expect([save(letter).ok, which(readFileSync(letter, "utf8"))]).toEqual([true, "new"]);
    } finally { chmodSync(join(home, "Documents"), 0o755); }
  });

  test.skipIf(process.platform !== "darwin")("somebody saves in the very moment of the exchange: theirs is in its place", () => {
    const version = versionNow(letter);
    const aside = join(home, "aside");
    writeFileSync(aside, NEW);
    writeFileSync(letter, "saved by another program\n");
    expect(() => exchangeIfStill(aside, letter, version)).toThrow("changed_on_disk");
    expect([readFileSync(letter, "utf8"), which(readFileSync(aside, "utf8"))]).toEqual(["saved by another program\n", "new"]);
  });

  test("nothing of a save is left behind", () => {
    save(letter);
    const kept = join(home, ".topics", "unfinished-saves");
    expect(existsSync(kept) ? readdirSync(kept) : []).toEqual([]);
  });
});
