/**
 * After any failure of a save the person has the old text whole or the new text
 * whole. The failures are real ones: a limit of the system on the size of a file
 * stops, or kills, the process in the middle of a write.
 *
 * @covers HOME-FILE-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

const read = (path: string) => performHomeOp("text", [home, path, true]) as { ok: boolean; code?: string; value?: { content: string; version: string; aside?: { id: string; at: number } } };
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
  const keptFor = (): string => join(home, ".topics", "unfinished-saves", ".topics-secrets", `${statSync(letter).dev}-${statSync(letter).ino}`);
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

  test("killed before the file was touched: it is as it was, and what was kept goes", () => {
    mkdirSync(keptFor(), { recursive: true });
    writeFileSync(join(keptFor(), "after"), NEW.slice(0, 1_000));
    expect(performHomeOp("finish", [home, letter]).ok).toBe(true);
    expect([which(read(letter).value?.content), existsSync(keptFor())]).toEqual(["old", false]);
  });
});

describe.skipIf(process.platform === "win32")("HOME-FILE-04: found again after the process died", () => {
  const SHORT = "short new text\n".repeat(5_000);
  const folder = (): string => join(home, ".topics", "unfinished-saves", ".topics-secrets");
  beforeEach(() => linkSync(letter, join(home, "twin.txt")));

  /** A save in a process that is killed before it writes, after a piece, or after the whole text but before the file is cut to length. */
  function killed(when: "before" | "during" | "after", text = NEW): void {
    const script = join(home, "killed.ts");
    writeFileSync(join(home, "typed.txt"), text);
    writeFileSync(script, `import { readFileSync, writeSync } from "node:fs";
import { writeHomeText } from ${JSON.stringify(join(import.meta.dir, "home-files-save.ts"))};
const [path, version, when] = process.argv.slice(2);
writeHomeText(${JSON.stringify(home)}, path, path, readFileSync(${JSON.stringify(join(home, "typed.txt"))}, "utf8"), version, (fd, bytes, offset, length, position) => {
  if (when !== "before") writeSync(fd, bytes, offset, when === "during" ? 50_000 : length, position);
  process.kill(process.pid, "SIGKILL");
  for (;;);
});`);
    const child = Bun.spawnSync([process.execPath, script, letter, versionNow(letter), when], { env: { ...process.env, NODE_ENV: "test" } });
    expect(child.signalCode).toBe("SIGKILL");
  }
  /** Opening the file, as the route does it. */
  function open(path = letter) {
    if (read(path).code === "unfinished_save") expect(performHomeOp("finish", [home, path]).ok).toBe(true);
    return read(path).value!;
  }
  const textsAside = (id: string) => (performHomeOp("aside", [home, letter, id, true]) as { value?: { before: string; after: string } }).value;
  /** The file is as it was found, and both texts can be seen. */
  function expectLeftAlone(found: string, typed = NEW): void {
    const opened = open();
    expect(opened.content === found).toBe(true);
    expect(readFileSync(letter, "utf8") === found).toBe(true);
    expect(opened.aside).toBeDefined();
    const kept = textsAside(opened.aside!.id);
    expect([which(kept?.before), kept?.after === typed]).toEqual(["old", true]);
  }

  test("killed before the write: the old text is there, and what was being saved can be seen", () => {
    killed("before");
    expectLeftAlone(OLD);
  });

  test("killed during the write: certainly ours, the save is finished, from either name", () => {
    killed("during");
    expect(which(readFileSync(letter, "utf8"))).toStartWith("a mix");
    const opened = open(join(home, "twin.txt"));
    expect([which(opened.content), opened.aside, readdirSync(folder())]).toEqual(["new", undefined, []]);
  });

  test("killed after the write, before the cut: the tail of the old text goes", () => {
    killed("after", SHORT);
    expect(readFileSync(letter, "utf8").length).toBe(OLD.length);
    const opened = open();
    expect([opened.content === SHORT, opened.aside, readdirSync(folder())]).toEqual([true, undefined, []]);
  });

  test("killed after the cut: the save was whole, nothing is said", () => {
    killed("after", SHORT);
    truncateSync(letter, SHORT.length);
    const opened = open();
    expect([opened.content === SHORT, opened.aside, readdirSync(folder())]).toEqual([true, undefined, []]);
  });

  const others: [string, () => string][] = [
    ["emptied", () => ""],
    ["cut short", () => readFileSync(letter, "utf8").slice(0, 60_000)],
    ["made longer", () => `${readFileSync(letter, "utf8")}a line of theirs\n`],
    ["written again", () => "written by hand\n"],
    ["put back as it was, but for a letter", () => `O${OLD.slice(1)}`],
  ];
  for (const [how, theirs] of others) {
    test(`${how} by another program meanwhile: theirs stays`, () => {
      killed("during");
      const found = theirs();
      writeFileSync(letter, found);
      expectLeftAlone(found);
    });
  }

  test("a file that looks half saved but was written later is not touched", () => {
    killed("during");
    const found = readFileSync(letter, "utf8");
    utimesSync(letter, new Date(), new Date(Date.now() + 60_000));
    expectLeftAlone(found);
  });

  test("replaced by another file with the same name: found by its path", () => {
    killed("during");
    rmSync(letter);
    writeFileSync(letter, "a new file\n");
    expectLeftAlone("a new file\n");
  });

  test("a file nobody may write any more still opens", () => {
    killed("during");
    writeFileSync(letter, "written by hand\n");
    chmodSync(letter, 0o444);
    expectLeftAlone("written by hand\n");
  });

  test("thrown away only when asked, and only by its own number; saving that text settles it", () => {
    killed("before");
    const { aside } = open();
    for (const id of ["../..", "", "00000000"]) expect(performHomeOp("dropAside", [home, letter, id]).ok).toBe(false);
    expect(open().aside).toEqual(aside!);
    expect(performHomeOp("dropAside", [home, letter, aside!.id]).ok).toBe(true);
    expect([open().aside, readdirSync(folder())]).toEqual([undefined, []]);
    killed("before");
    expect(performHomeOp("write", [home, letter, NEW, open().version]).ok).toBe(true);
    expect([which(open().content), open().aside]).toEqual(["new", undefined]);
  });

  /** What is kept, as if it had been written for `path`'s number: on a disk that gives a number out again. */
  function numberGoesTo(path: string): void {
    const about = findAbout();
    const { dev, ino } = statSync(path);
    renameSync(dirname(about), join(dirname(dirname(about)), `${dev}-${ino}`));
  }
  const findAbout = (): string => join(folder(), readdirSync(folder(), { recursive: true, encoding: "utf8" }).find((name) => name.endsWith("about.json"))!);

  test("the file is thrown away and a new one gets its number: the new one shows no text of the other", async () => {
    killed("before");
    rmSync(letter);
    rmSync(join(home, "twin.txt"));
    await Bun.sleep(20);
    const other = join(home, "Documents", "shopping.txt");
    writeFileSync(other, "bread\n");
    numberGoesTo(other);
    expect([open(other).content, open(other).aside]).toEqual(["bread\n", undefined]);
    // The texts are not thrown away either: the file they belong to may come back.
    expect(existsSync(findAbout())).toBe(true);
  });

  test("a file renamed, moved or written again keeps its save", () => {
    killed("before");
    mkdirSync(join(home, "Archive"));
    const moved = join(home, "Archive", "letter of may.txt");
    renameSync(letter, moved);
    writeFileSync(moved, "written by hand\n");
    const { content, aside } = open(moved);
    expect(content).toBe("written by hand\n");
    const texts = (performHomeOp("aside", [home, moved, aside!.id, true]) as { value?: { before: string; after: string } }).value;
    expect([which(texts?.before), which(texts?.after)]).toEqual(["old", "new"]);
  });

  test("a text with a key in it waits for a gesture, as the file does", () => {
    killed("before", `password = "${["kR7", "vQ2", "xL9", "mT4"].join("")}"\n`);
    const { id } = open().aside!;
    expect(performHomeOp("aside", [home, letter, id, false])).toMatchObject({ ok: false, code: "secret_file" });
    expect(performHomeOp("aside", [home, letter, id, true]).ok).toBe(true);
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
    const kept = join(home, ".topics", "unfinished-saves", ".topics-secrets");
    expect(existsSync(kept) ? readdirSync(kept) : []).toEqual([]);
  });
});
