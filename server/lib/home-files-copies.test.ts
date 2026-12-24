/**
 * What a copy leaves when its process dies goes away at the next start, and only
 * that: a folder is ours because it was written down, never because of its name.
 *
 * @covers HOME-FILE-04
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performHomeOp } from "./home-files-disk";

let home: string;
let docs: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "topics-copies-")));
  docs = join(home, "Documents");
  mkdirSync(join(docs, "album"), { recursive: true });
  for (let i = 0; i < 200; i++) writeFileSync(join(docs, "album", `${i}.txt`), "x".repeat(1_000));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const left = (): string[] => readdirSync(docs).filter((name) => name.startsWith(".topics-copy-"));
const notes = (): string[] => { try { return readdirSync(join(home, ".topics", "unfinished-copies")); } catch { return []; } };
const sweep = () => performHomeOp("sweepCopies", [home]);

/** A copy whose process is killed as soon as its folder has something in it. */
async function killedCopy(): Promise<string> {
  const script = join(home, "copy.ts");
  writeFileSync(script, `import { performHomeOp } from ${JSON.stringify(join(import.meta.dir, "home-files-disk.ts"))};
for (let i = 0; ; i++) performHomeOp("copy", [${JSON.stringify(home)}, ${JSON.stringify(join(docs, "album"))}, ${JSON.stringify(join(docs, "copy-"))} + i]);`);
  for (let attempt = 0; attempt < 20; attempt++) {
    const child = Bun.spawn([process.execPath, script], { env: { ...process.env, NODE_ENV: "test" }, stdout: "ignore", stderr: "ignore" });
    const until = Date.now() + 10_000;
    while (left().length === 0 && Date.now() < until) await Bun.sleep(1);
    child.kill("SIGKILL");
    await child.exited;
    const [name] = left();
    if (name) return join(docs, name);
  }
  throw new Error("no copy was caught half way");
}

describe.skipIf(process.platform === "win32")("HOME-FILE-04: a copy whose process died", () => {
  test("its folder goes at the next start; one with the same kind of name that nobody wrote down stays", async () => {
    const theirs = join(docs, ".topics-copy-0123456789abcdef");
    const ours = await killedCopy();
    mkdirSync(theirs);
    writeFileSync(join(theirs, "letter.txt"), "mine\n");
    expect(sweep().ok).toBe(true);
    expect([existsSync(ours), readFileSync(join(theirs, "letter.txt"), "utf8"), notes()]).toEqual([false, "mine\n", []]);
    expect(readdirSync(join(docs, "album")).length).toBe(200);
  }, 60_000);

  test("another folder under the name that was written down stays", async () => {
    const ours = await killedCopy();
    renameSync(ours, join(docs, "kept by the person"));
    mkdirSync(ours);
    writeFileSync(join(ours, "letter.txt"), "mine\n");
    expect(sweep().ok).toBe(true);
    expect([readFileSync(join(ours, "letter.txt"), "utf8"), existsSync(join(docs, "kept by the person"))]).toEqual(["mine\n", true]);
  }, 60_000);

  test("a copy another Topics is still making is left alone", async () => {
    const ours = await killedCopy();
    const [note] = notes();
    const path = join(home, ".topics", "unfinished-copies", note!);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")) as object, pid: process.ppid }));
    expect(sweep().ok).toBe(true);
    expect([existsSync(ours), notes()]).toEqual([true, [note!]]);
  }, 60_000);

  test("a note that points anywhere else removes nothing", () => {
    mkdirSync(join(home, ".topics", "unfinished-copies"), { recursive: true });
    writeFileSync(join(home, ".topics", "unfinished-copies", "album.json"), JSON.stringify({ path: join(docs, "album"), pid: 0, id: "0-0" }));
    expect(sweep().ok).toBe(true);
    expect(readdirSync(join(docs, "album")).length).toBe(200);
  });

  test("a copy that ends leaves neither folder nor note", () => {
    expect(performHomeOp("copy", [home, join(docs, "album"), join(docs, "again")]).ok).toBe(true);
    expect([left(), notes()]).toEqual([[], []]);
  });
});
