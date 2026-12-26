/**
 * What the home files answer once the door is open: the folder, the search, the
 * undo that cannot be offered, a refusal of macOS, a request of macOS left
 * waiting. On a fake home folder, with no window and no real Trash.
 *
 * @covers HOME-FILE-04
 * @covers HOME-FILE-06
 * @covers HOME-FILE-07
 * @covers HOME-FILE-08
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performHomeOp } from "../lib/home-files-disk";
import { asHomeFileError, isSecretFile } from "../lib/home-files-path";
import { spotlightQuery, trashedTo } from "../lib/home-files-system";
import { createHomeDisk, DiskWaiting, homeFilesWorkerSpec } from "../lib/home-files-thread";
import { homeBench, q, type HomeBench } from "./home-files-test-support";

let bench: HomeBench;
beforeEach(async () => { bench = await homeBench(); });
afterEach(() => bench.close());

const list = (path: string) => `/api/home-files/list?path=${q(path)}`;
interface Entry { name: string; kind: string; size: number; mtime: number; linked?: boolean; folder?: string }
const entriesOf = async (res: Response) => ((await res.json()) as { entries: Entry[] }).entries;

describe("HOME-FILE-07: one folder at a time", () => {
  test("the listing holds the folder's own entries and nothing from inside them", async () => {
    mkdirSync(join(bench.home, "Projects", "site", "deep"), { recursive: true });
    const entries = await entriesOf(await bench.app("GET", list(join(bench.home, "Projects"))));
    expect(entries.map((e) => e.name).sort()).toEqual([".env", "site"]);
    expect(entries.find((e) => e.name === "site")).toMatchObject({ kind: "folder" });
  });

  test("a link that stays inside reads as what it leads to", async () => {
    symlinkSync(join(bench.home, "Projects"), join(bench.home, "Documents", "work"), "dir");
    const entries = await entriesOf(await bench.app("GET", list(join(bench.home, "Documents"))));
    expect(entries.find((e) => e.name === "work")).toMatchObject({ kind: "folder", linked: true });
    const opened = (await (await bench.app("GET", list(join(bench.home, "Documents", "work")))).json()) as { path: string };
    expect(opened.path).toBe(join(bench.home, "Projects"));
  });

  test("on macOS the search asks the index and walks nothing; what it answers is judged like any path", async () => {
    bench.close();
    const asked: string[][] = [];
    let home = "";
    bench = await homeBench({
      run: async (command) => {
        asked.push(command);
        const answer = [join(home, "Documents", "notes.txt"), "/etc/notes.txt", join(home, "Documents", "way-out", "secret.txt"), join(home, "gone-notes.txt")];
        return { code: 0, stdout: answer.join("\0") + "\0" };
      },
    });
    home = bench.home;
    const found = await entriesOf(await bench.app("GET", `/api/home-files/search?path=${q(home)}&q=notes`));
    expect(found.map((e) => join(e.folder!, e.name))).toEqual([join(home, "Documents", "notes.txt")]);
    expect(asked).toEqual([["/usr/bin/mdfind", "-0", "-onlyin", home, 'kMDItemFSName == "*notes*"cd']]);
  });

  test("elsewhere the search walks for a bounded time, nearest first", async () => {
    bench.close();
    bench = await homeBench({ platform: "linux" });
    mkdirSync(join(bench.home, "Projects", "a", "b"), { recursive: true });
    writeFileSync(join(bench.home, "Projects", "a", "b", "NOTES-deep.md"), "");
    const found = await entriesOf(await bench.app("GET", `/api/home-files/search?path=${q(bench.home)}&q=notes`));
    expect(found.map((e) => e.name)).toEqual(["notes.txt", "NOTES-deep.md"]);
    expect(bench.asked).toEqual([]);
  });

  test("a name typed in the search stays a name in the index's language", () => {
    expect(spotlightQuery('a" || kMDItemKind == "*')).toBe('kMDItemFSName == "*a\\" || kMDItemKind == \\"\\**"cd');
  });

  test("ten thousand entries are read off the server's loop", async () => {
    const big = join(bench.home, "Projects", "big");
    mkdirSync(big);
    for (let i = 0; i < 10_000; i++) writeFileSync(join(big, `file-${i}.txt`), "");
    await bench.app("GET", list(bench.home));
    let worst = 0;
    let last = performance.now();
    const beat = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 1);
    const from = performance.now();
    const res = await bench.app("GET", list(big));
    const took = performance.now() - from;
    clearInterval(beat);
    expect(await entriesOf(res)).toHaveLength(10_000);
    // The first drawing asks for less: names and kinds, with the rest to come.
    const again = performance.now();
    const rough = (await (await bench.app("GET", `${list(big)}&quick=1`)).json()) as { rough?: boolean; entries: Entry[] };
    console.log(`[home-files] 10,000 names for the first drawing: ${(performance.now() - again).toFixed(1)} ms`);
    expect([rough.rough, rough.entries.length, rough.entries[0]!.size]).toEqual([true, 10_000, -1]);
    const small = (await (await bench.app("GET", `${list(bench.home)}&quick=1`)).json()) as { rough?: boolean; entries: Entry[] };
    expect([small.rough, small.entries[0]!.size >= 0]).toEqual([undefined, true]);
    console.log(`[home-files] 10,000 entries: ${took.toFixed(1)} ms, longest pause of the loop ${worst.toFixed(1)} ms`);
    // The reading itself is what must not sit on the loop: the pause stays well under the time it takes.
    expect(worst).toBeLessThan(Math.max(20, took * 0.7));
  });
});

describe("HOME-FILE-08: a refusal or a request of macOS", () => {
  test("a refusal of the privacy settings names the panel that changes it", () => {
    const refusal = Object.assign(new Error("x"), { code: "EPERM" });
    expect(asHomeFileError(refusal, "darwin").code).toBe("macos_permission");
    expect(asHomeFileError(refusal, "linux").code).toBe("no_access");
    expect(asHomeFileError(Object.assign(new Error("x"), { code: "EACCES" }), "darwin").code).toBe("no_access");
  });

  test("a read held by a request is told in time, the loop goes on, and asking again does not pile up", async () => {
    const stuck = join(bench.base, "stuck-worker.ts");
    const seen = join(bench.base, "seen");
    const answered = join(bench.base, "answered");
    mkdirSync(seen);
    // Held until the test says so, as by a person who has not answered yet: only a loop that goes on can say it.
    writeFileSync(stuck, `import { existsSync, writeFileSync } from "node:fs";
let n = 0;
const cell = new Int32Array(new SharedArrayBuffer(4));
self.onmessage = (e) => { writeFileSync(${JSON.stringify(seen)} + "/" + n++, ""); while (!existsSync(${JSON.stringify(answered)})) Atomics.wait(cell, 0, 0, 10); self.postMessage({ id: e.data.id, answer: { ok: true, value: "late" } }); };`);
    const disk = createHomeDisk(() => stuck, 120);
    try {
      const first = disk.run("list", "/h", "/h").catch((e) => e);
      const second = disk.run("list", "/h", "/h").catch((e) => e);
      expect(await first).toBeInstanceOf(DiskWaiting);
      expect(await second).toBeInstanceOf(DiskWaiting);
      writeFileSync(answered, "");
      const later = await createLater(() => disk.run("list", "/h", "/h"));
      expect(later).toBe("late");
      expect(readdirSync(seen).length).toBeLessThanOrEqual(2);
    } finally { disk.stop(); }
  });

  /** The page's own retry: ask again until the request has been answered. */
  async function createLater(ask: () => Promise<unknown>): Promise<unknown> {
    for (let i = 0; i < 20; i++) {
      try { return await ask(); } catch (error) { if (!(error instanceof DiskWaiting)) throw error; }
    }
    throw new Error("never answered");
  }

  test("the thread's module is found beside its file and inside the compiled app", () => {
    expect(homeFilesWorkerSpec("file:///$bunfs/root/topics-server")).toBe("./lib/home-files-worker.ts");
    expect(homeFilesWorkerSpec("file:///app/server/lib/home-files-thread.ts")).toBe("file:///app/server/lib/home-files-worker.ts");
    const build = readFileSync(join(import.meta.dir, "..", "..", "scripts", "build-server-sidecar.sh"), "utf8");
    expect(build).toContain("./server/lib/home-files-worker.ts");
  });
});

describe("HOME-FILE-04: moves, copies and an undo that cannot be offered", () => {
  test("a copy of a folder keeps its files and its links as links", async () => {
    const from = join(bench.home, "Documents");
    const to = join(bench.home, "Projects", "Documents copy");
    expect((await bench.app("POST", "/api/home-files/copy", { from, to })).status).toBe(200);
    expect(readFileSync(join(to, "notes.txt"), "utf8")).toBe("hello\n");
    const copied = await entriesOf(await bench.app("GET", list(to)));
    expect(copied.find((e) => e.name === "innocent.txt")).toMatchObject({ kind: "link" });
  });

  test("a folder never goes inside itself, and what was there stays", async () => {
    const from = join(bench.home, "Documents");
    for (const target of ["/api/home-files/move", "/api/home-files/copy"]) {
      const res = await bench.app("POST", target, { from, to: join(from, "again") });
      expect([target, res.status, ((await res.json()) as { code: string }).code]).toEqual([target, 409, "into_itself"]);
    }
    expect(readFileSync(join(from, "notes.txt"), "utf8")).toBe("hello\n");
  });

  test("saving keeps the file, its version moves on, and a second save starts from it", async () => {
    const path = join(bench.home, "Documents", "notes.txt");
    const read = (await (await bench.app("GET", `/api/home-files/content?path=${q(path)}`)).json()) as { version: string; content: string };
    expect(read.content).toBe("hello\n");
    const saved = (await (await bench.app("PUT", "/api/home-files/content", { path, content: "città\n", version: read.version })).json()) as { version: string };
    expect(readFileSync(path, "utf8")).toBe("città\n");
    expect((await bench.app("PUT", "/api/home-files/content", { path, content: "x\n", version: saved.version })).status).toBe(200);
    expect(readFileSync(path, "utf8")).toBe("x\n");
  });

  test("a file that is not text says so instead of being opened and ruined", async () => {
    const oldText = join(bench.home, "Documents", "latin.txt");
    writeFileSync(oldText, Buffer.from([0x63, 0x69, 0x74, 0x74, 0xe0]));
    expect((await bench.app("GET", `/api/home-files/content?path=${q(oldText)}`)).status).toBe(415);
  });

  test("when the system does not say where the item went, no undo is promised", async () => {
    bench.close();
    bench = await homeBench({ trash: async () => ({ ok: true, via: "system" }) });
    const res = (await (await bench.app("POST", "/api/home-files/trash", { paths: [join(bench.home, "Documents", "notes.txt")] })).json()) as { done: { undoable: boolean }[] };
    expect(res.done[0]!.undoable).toBe(false);
  });

  test("the answer of the Trash of macOS names the place, quotes in the name included", () => {
    expect(trashedTo('# Moved "/h/a "b".txt" to "/h/.Trash/a "b" 2.txt"\n', '/h/a "b".txt')).toBe('/h/.Trash/a "b" 2.txt');
    expect(trashedTo("# Error attempting to move", "/h/a")).toBeNull();
  });
});

test("HOME-FILE-06: what holds keys, and what only talks about them", () => {
  for (const name of [".env", ".env.local", ".ssh/config", ".aws/credentials", "Library/Keychains/login.keychain-db", "id_rsa", "server.pem", "api-token.txt", ".netrc", ".zsh_history"]) {
    expect([name, isSecretFile("/h", `/h/${name}`)]).toEqual([name, true]);
  }
  for (const name of [".env.example", "id_rsa.pub", "tokens.ts", "secrets.md", "notes.txt", "Documents/keyboard.png", "package.json"]) {
    expect([name, isSecretFile("/h", `/h/${name}`)]).toEqual([name, false]);
  }
});

test("HOME-FILE-07: an operation nobody foresaw is an error, not a crash of the thread", () => {
  expect(performHomeOp("list", [bench.home, join(bench.home, "nowhere")])).toEqual({ ok: false, code: "not_found" });
});
