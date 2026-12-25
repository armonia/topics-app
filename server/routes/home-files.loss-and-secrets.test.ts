/**
 * What a copy may never take away, and what may never be shown unasked: through
 * the real routes, on a fake home folder.
 *
 * @covers HOME-FILE-04
 * @covers HOME-FILE-06
 * @covers HOME-FILE-08
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { performHomeOp } from "../lib/home-files-disk";
import { writeHomeText } from "../lib/home-files-save";
import { createHomeDisk } from "../lib/home-files-thread";
import { homeBench, q, type HomeBench } from "./home-files-test-support";

let bench: HomeBench;
beforeEach(async () => { bench = await homeBench(); });
afterEach(() => bench.close());

const at = (...parts: string[]): string => join(bench.home, ...parts);
const put = (path: string, text: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const code = async (res: Response): Promise<string | undefined> => ((await res.json()) as { code?: string }).code;
const post = (route: string, body: unknown): Promise<Response> => bench.app("POST", `/api/home-files/${route}`, body);
const ask = async (route: "content" | "raw" | "thumbnail", path: string, extra = ""): Promise<number> =>
  (await bench.app("GET", `/api/home-files/${route}?path=${q(path)}${extra}`)).status;
const leftovers = (folder: string): string[] => readdirSync(folder).filter((name) => name.startsWith(".topics-copy-"));

describe("HOME-FILE-04: a copy never takes away what somebody saved meanwhile", () => {
  /** Enough files that something can happen while they are copied. */
  const crowd = (folder: string): void => {
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 2_000; i++) writeFileSync(join(folder, `page ${i}.txt`), "x");
  };
  /** Saves a document under the name the copy is going to, as soon as that name exists or right after the start. */
  async function saveDuring(copy: Promise<Response>, to: string): Promise<{ res: Response; document: string }> {
    const document = join(to, "my document.txt");
    let over = false;
    void copy.then(() => { over = true; });
    for (let i = 0; i < 40 && !over && !existsSync(to); i++) await Bun.sleep(1);
    mkdirSync(to, { recursive: true });
    writeFileSync(document, "written while it was copying\n");
    return { res: await copy, document };
  }

  test.skipIf(process.platform === "win32")("the copy fails on a pipe: the document saved in its place is still there", async () => {
    crowd(at("Documents", "album"));
    expect(Bun.spawnSync(["mkfifo", at("Documents", "album", "pipe")]).exitCode).toBe(0);
    const { res, document } = await saveDuring(post("copy", { from: at("Documents", "album"), to: at("Projects", "album") }), at("Projects", "album"));
    expect(res.ok).toBe(false);
    expect(readFileSync(document, "utf8")).toBe("written while it was copying\n");
    expect(readdirSync(dirname(document))).toEqual(["my document.txt"]);
    expect(leftovers(at("Projects"))).toEqual([]);
  });

  test("the name is taken while a good copy runs: refused, and the two are not mixed", async () => {
    crowd(at("Documents", "album"));
    const { res, document } = await saveDuring(post("copy", { from: at("Documents", "album"), to: at("Projects", "album") }), at("Projects", "album"));
    expect([res.status, await code(res)]).toEqual([409, "exists"]);
    expect(readdirSync(dirname(document))).toEqual(["my document.txt"]);
    expect(leftovers(at("Projects"))).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a pipe is not copied, and the answer says that is why", async () => {
    mkdirSync(at("Documents", "tools"));
    Bun.spawnSync(["mkfifo", at("Documents", "tools", "pipe")]);
    for (const [from, to] of [[at("Documents", "tools"), at("Projects", "tools")], [at("Documents", "tools", "pipe"), at("Projects", "pipe")]] as const) {
      const res = await post("copy", { from, to });
      expect([res.status, await code(res), existsSync(to)]).toEqual([409, "special_file", false]);
    }
    expect(leftovers(at("Projects"))).toEqual([]);
  });

  test("a whole copy arrives complete and leaves nothing behind", async () => {
    put(at("Documents", "album", "deep", "one.txt"), "one\n");
    expect((await post("copy", { from: at("Documents", "album"), to: at("Projects", "album") })).status).toBe(200);
    expect(readFileSync(at("Projects", "album", "deep", "one.txt"), "utf8")).toBe("one\n");
    expect((await post("copy", { from: at("Documents", "notes.txt"), to: at("Projects", "notes.txt") })).status).toBe(200);
    expect(readFileSync(at("Projects", "notes.txt"), "utf8")).toBe("hello\n");
    expect(leftovers(at("Projects"))).toEqual([]);
  });
});

test("HOME-FILE-04: a file whose save was cut in half opens whole, as text and as an attachment", async () => {
  const cut = (name: string): string => {
    const path = put(at("Documents", name), "the old text\n");
    linkSync(path, at("Projects", name));
    const { version } = (performHomeOp("text", [bench.home, path, true]) as { value: { version: string } }).value;
    let calls = 0;
    expect(() => writeHomeText(bench.home, path, path, "THE NEW TEXT, LONGER\n", version, (fd, bytes, offset, _length, position) => {
      if (calls++) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return writeSync(fd, bytes, offset, 6, position);
    })).toThrow("unfinished_save");
    expect(readFileSync(path, "utf8")).toBe("THE NE" + "d text\n");
    return path;
  };
  const asText = await bench.app("GET", `/api/home-files/content?path=${q(cut("one.txt"))}`);
  expect([asText.status, ((await asText.json()) as { content: string }).content]).toEqual([200, "THE NEW TEXT, LONGER\n"]);
  const attached = await bench.app("GET", `/api/home-files/raw?path=${q(cut("two.txt"))}`);
  expect([attached.status, await attached.text()]).toEqual([200, "THE NEW TEXT, LONGER\n"]);
});

test("HOME-FILE-08: a long copy does not keep a short change waiting", async () => {
  const done = join(bench.base, "copied");
  const slow = put(join(bench.base, "slow-copy.ts"), `import { existsSync } from "node:fs";
const cell = new Int32Array(new SharedArrayBuffer(4));
self.onmessage = (e) => {
  while (e.data.op === "copy" && !existsSync(${JSON.stringify(done)})) Atomics.wait(cell, 0, 0, 10);
  self.postMessage({ id: e.data.id, answer: { ok: true, value: { path: e.data.op } } });
};`);
  const disk = createHomeDisk(() => slow);
  try {
    const copy = disk.run("copy", "/h", "/h/a", "/h/b");
    // The copy ends only after this answer: were the two in one lane, it would never come.
    expect(await disk.run("create", "/h", "/h/c", "file")).toEqual({ path: "create" });
    writeFileSync(done, "");
    expect(await copy).toEqual({ path: "copy" });
  } finally { disk.stop(); }
});

// Put together here, so that no scanner takes a fixture for a real key.
const TOKEN = `gh${"p_"}${"a1B2".repeat(9)}`;
const PEM = `-----BEGIN ${"PRIVATE"} KEY-----\n${"MIIEvQIBADANBgkqhkiG".repeat(4)}\n-----END ${"PRIVATE"} KEY-----\n`;

describe("HOME-FILE-06: what holds a key waits for a gesture, whatever its name", () => {
  test("the names a real home folder has are recognised", async () => {
    const files = [".zshenv", ".claude.json", ".config/gh/hosts.yml", ".config/rclone/rclone.conf", "Documents/gcp-key.json", "Documents/server.key.bak", "Projects/prod.env"];
    for (const name of files) {
      const path = put(at(name), "harmless\n");
      expect([name, await ask("content", path), await ask("raw", path), await ask("thumbnail", path)]).toEqual([name, 403, 403, 403]);
      expect([name, await ask("content", path, "&confirmed=1")]).toEqual([name, 200]);
      const { entries } = (await (await bench.app("GET", `/api/home-files/list?path=${q(dirname(path))}`)).json()) as { entries: { name: string; secret?: boolean }[] };
      expect([name, entries.find((e) => path.endsWith(`/${e.name}`))?.secret]).toEqual([name, true]);
    }
  });

  test("a key under an innocent name is found by what it says: preview, attachment and picture of it", async () => {
    for (const [name, text] of [
      ["shopping.txt", PEM], ["notes 2.txt", `remember\n${TOKEN}\n`], ["list.txt", "DB_PASSWORD=correct-horse-battery\n"],
      ["config.txt", '{"access_token": "q8Zr41mXx0Lw93"}'], ["photo-notes.md", `export SHOP_API_KEY=${"9f3a".repeat(6)}\n`],
    ] as const) {
      const path = put(at("Documents", name), text);
      expect([name, await ask("content", path), await ask("raw", path), await ask("thumbnail", path)]).toEqual([name, 403, 403, 403]);
      expect([name, await ask("content", path, "&confirmed=1")]).toEqual([name, 200]);
    }
  });

  test("files that only talk about passwords open as before", async () => {
    for (const [name, text] of [
      ["README.md", "# Login\n\nThe password must have 8 letters. Set API_KEY=your-key-here, or TOKEN=<token>.\n\n    export SECRET_KEY=changeme\n"],
      ["auth.ts", "export const PINNED_KEY = 'home-files:pinned';\nconst password: string = form.password;\nconst apiKey = process.env.API_KEY;\n"],
      ["it.json", '{"password": "Password", "token": "Gettone"}'], ["keybindings.json", '[{"key": "cmd+k", "command": "clear"}]'],
      ["tokenizer.json", '{"model": "bpe", "max_tokens": 4096}'], [".env.example", "API_KEY=\nDB_PASSWORD=example\n"],
    ] as const) {
      const path = put(at("Documents", name), text);
      expect([name, await ask("content", path), await ask("raw", path)]).toEqual([name, 200, 200]);
    }
  });

  test("Topics' own credentials are neither copied, moved, thrown away nor written, alone or inside their folder", async () => {
    const vault = put(at(".topics-secrets", "providers.json"), "fixture-private-marker");
    const env = put(at(".topics-server-env"), "export FIXTURE=fixture-private-marker\n");
    put(at("Projects", "app", ".topics-secrets", "one"), "fixture-private-marker");
    for (const from of [vault, env, at(".topics-secrets")]) {
      const to = at("Documents", "innocent");
      for (const route of ["copy", "move"]) expect([route, from, await code(await post(route, { from, to }))]).toEqual([route, from, "topics_secret"]);
      const { failed } = (await (await post("trash", { paths: [from] })).json()) as { failed: { code: string }[] };
      expect([from, failed[0]?.code, existsSync(from), existsSync(to)]).toEqual([from, "topics_secret", true, false]);
    }
    // A folder that holds them takes them along.
    expect(await code(await post("copy", { from: at("Projects", "app"), to: at("Documents", "app") }))).toBe("topics_secret");
    expect([existsSync(at("Documents", "app")), leftovers(at("Documents"))]).toEqual([false, []]);
    expect(await code(await post("create", { path: at(".topics-secrets", "new"), kind: "file" }))).toBe("topics_secret");
    expect(await code(await bench.app("PUT", "/api/home-files/content", { path: vault, content: "x", version: "1-1-1" }))).toBe("topics_secret");
    expect(readFileSync(vault, "utf8")).toBe("fixture-private-marker");
    expect(await ask("content", env, "&confirmed=1")).toBe(403);
  });
});

describe("HOME-FILE-06: the folders Topics keeps for itself stay closed in the page", () => {
  const MARK = "fixture-private-marker";
  /** One folder in Topics' own, one in a project, and two links with an innocent name: to the folder and to a file of it. */
  function plant(): { folders: string[]; files: string[] } {
    const kept = put(at(".topics", ".topics-secrets", "marker-one.txt"), MARK);
    const inProject = put(at("Projects", "app", ".topics-secrets", "marker-two.txt"), MARK);
    const [doorway, letter] = [at("Documents", "holidays"), at("Documents", "marker-letter.txt")];
    symlinkSync(dirname(kept), doorway, "dir");
    symlinkSync(kept, letter);
    // Another spelling is the same folder only on a disk that ignores case; elsewhere it is not there at all.
    const respelled = [at(".topics", ".TOPICS-Secrets"), at(".TOPICS", ".topics-SECRETS")].filter((path) => existsSync(path));
    if (process.platform === "darwin") expect(respelled.length).toBe(2);
    const folders = [dirname(kept), dirname(inProject), doorway, join(at("Documents"), "..", ".topics", ".topics-secrets"), ...respelled];
    return { folders, files: [letter, ...folders.map((folder) => join(folder, folder === dirname(inProject) ? "marker-two.txt" : "marker-one.txt"))] };
  }

  test("a folder of theirs does not open: list, quick list, search inside it, file manager", async () => {
    for (const folder of plant().folders) {
      const calls = [
        await bench.app("GET", `/api/home-files/list?path=${q(folder)}`), await bench.app("GET", `/api/home-files/list?path=${q(folder)}&quick=1`),
        await bench.app("GET", `/api/home-files/search?path=${q(folder)}&q=marker`),
        await post("reveal", { path: folder, open: true }), await post("reveal", { path: folder }),
      ];
      for (const res of calls) {
        const text = await res.text();
        expect([folder, res.status, text.includes("topics_secret"), text.includes("marker-")]).toEqual([folder, 403, true, false]);
      }
    }
    expect(bench.asked).toEqual([]);
  });

  test("a file of theirs is neither read nor drawn, not even on request", async () => {
    for (const path of plant().files) {
      for (const route of ["content", "raw", "thumbnail"] as const) {
        for (const extra of ["", "&confirmed=1"]) {
          const res = await bench.app("GET", `/api/home-files/${route}?path=${q(path)}${extra}`);
          expect([path, route, extra, res.status, (await res.text()).includes(MARK)]).toEqual([path, route, extra, 403, false]);
        }
      }
      expect([path, (await post("reveal", { path })).status]).toEqual([path, 403]);
    }
  });

  test("the search never names them, with the index of macOS and with the walk of the other systems", async () => {
    const names = async (within: HomeBench): Promise<string[]> => {
      const res = await within.app("GET", `/api/home-files/search?path=${q(within.home)}&q=marker`);
      return ((await res.json()) as { entries: { name: string }[] }).entries.map((entry) => entry.name).sort();
    };
    const { files, folders } = plant();
    put(at("Documents", "marker-mine.txt"), "mine\n");
    const everything = [...files, ...folders, at("Documents", "marker-mine.txt")];
    bench.close();
    for (const platform of ["darwin", "linux"] as const) {
      bench = await homeBench({ platform, run: async () => ({ code: 0, stdout: indexed.join("\0") }) });
      const indexed = everything.map((path) => path.replace(/^.*?[\\/]home(?=[\\/])/, bench.home));
      plant();
      put(at("Documents", "marker-mine.txt"), "mine\n");
      expect([platform, await names(bench)]).toEqual([platform, ["marker-mine.txt"]]);
      if (platform === "darwin") bench.close();
    }
  });
});
