/**
 * Who may open the home folder, and how far a path may lead.
 *
 * Every case goes through the real access gate and the real router, on a fake
 * home folder. Each fails if the guard it names is taken away.
 *
 * @covers HOME-FILE-01
 * @covers HOME-FILE-02
 * @covers HOME-FILE-03
 * @covers HOME-FILE-04
 * @covers HOME-FILE-05
 * @covers HOME-FILE-06
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashToken, SESSION_COOKIE } from "../lib/device-auth";
import { moveIfFree } from "../lib/home-files-path";
import { markNodeDevice } from "../../scripts/lib/db/node-scope";
import { clearTestKey } from "../lib/person-signature-test-support";
import { createAppContext } from "../utils";
import { homeBench, q, type HomeBench } from "./home-files-test-support";

let bench: HomeBench;
beforeEach(async () => { bench = await homeBench(); });
afterEach(() => bench.close());

type Call = [method: string, target: string, body?: unknown];
const list = (path: string) => `/api/home-files/list?path=${q(path)}`;
const content = (path: string, extra = "") => `/api/home-files/content?path=${q(path)}${extra}`;
const raw = (path: string, extra = "") => `/api/home-files/raw?path=${q(path)}${extra}`;
const thumbnail = (path: string) => `/api/home-files/thumbnail?path=${q(path)}`;
const code = async (res: Response) => ((await res.json()) as { code?: string }).code;
interface Listing { entries: { name: string; kind: string; secret?: boolean; outside?: boolean }[] }
interface Outcome { done: { id: string }[]; failed: { code: string }[] }
const listing = async (path: string) => (await (await bench.app("GET", list(path))).json()) as Listing;
const outcome = async (target: string, body: unknown) => (await (await bench.app("POST", target, body)).json()) as Outcome;

/** Every route, with a body that would work: a new route must be added here. */
const everyRoute = (home: string): Call[] => {
  const notes = join(home, "Documents", "notes.txt");
  return [
    ["GET", list(home)],
    ["GET", content(notes)],
    ["GET", raw(notes)],
    ["GET", thumbnail(notes)],
    ["GET", `/api/home-files/aside?path=${q(notes)}&id=0a1b2c3d`],
    ["POST", "/api/home-files/drop-aside", { path: notes, id: "0a1b2c3d" }],
    ["GET", `/api/home-files/search?q=notes&path=${q(home)}`],
    ["PUT", "/api/home-files/content", { path: notes, content: "taken", version: "x" }],
    ["POST", "/api/home-files/create", { path: join(home, "new.txt"), kind: "file" }],
    ["POST", "/api/home-files/move", { from: notes, to: join(home, "moved.txt") }],
    ["POST", "/api/home-files/copy", { from: notes, to: join(home, "copy.txt") }],
    ["POST", "/api/home-files/trash", { paths: [notes] }],
    ["POST", "/api/home-files/restore", { ids: ["x"] }],
    ["POST", "/api/home-files/reveal", { path: home }],
    ["POST", "/api/home-files/permission-panel", { panel: "files" }],
    ["POST", "/api/home-files/lock", {}],
  ];
};

/** Nothing on the disk moved and nothing was asked of the system. */
function expectUntouched(): void {
  expect(readFileSync(join(bench.home, "Documents", "notes.txt"), "utf8")).toBe("hello\n");
  expect(readdirSync(bench.home).sort()).toEqual([".Trash", ".ssh", "Documents", "Projects"]);
  expect(bench.asked).toEqual([]);
}

describe("HOME-FILE-02: only the app on this machine, and the server decides", () => {
  /** An owner's phone, paired and trusted for everything else. */
  function pairOwnerPhone(): Record<string, string> {
    const now = Date.now();
    bench.db.run("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at) VALUES ('dev-1', 'phone', ?, ?, ?)", [hashToken("phone-session"), now, now]);
    bench.db.run("INSERT INTO people (id, display_name, created_at, updated_at) VALUES ('p-owner', 'owner', ?, ?)", [now, now]);
    bench.db.run("INSERT INTO installation_owners (person_id, added_at, is_default) VALUES ('p-owner', ?, 0)", [now]);
    bench.db.run("UPDATE devices SET person_id = 'p-owner' WHERE id = 'dev-1'");
    return { cookie: `${SESSION_COOKIE}=phone-session` };
  }

  /** What a remote caller may write to pass for this machine. */
  const LIES = {
    origin: "tauri://localhost", host: "127.0.0.1:3333",
    "x-forwarded-for": "127.0.0.1", "x-real-ip": "127.0.0.1", "cf-connecting-ip": "127.0.0.1", forwarded: "for=127.0.0.1",
    "x-topics-action-origin": "interface",
  };

  test("the owner's phone on the LAN is refused on every route, lies and a stolen grant included", async () => {
    const grant = await bench.unlock();
    const phone = pairOwnerPhone();
    for (const [method, target, body] of everyRoute(bench.home)) {
      const res = await bench.knock(method, target, { body, peer: "192.168.1.7", grant, headers: { ...LIES, ...phone } });
      expect([target, res.status, await code(res)]).toEqual([target, 403, "home_files_elsewhere"]);
    }
    expectUntouched();
  });

  test("through the tunnel the peer is loopback, and it is refused all the same", async () => {
    const grant = await bench.unlock();
    const phone = pairOwnerPhone();
    for (const [method, target, body] of everyRoute(bench.home)) {
      const res = await bench.knock(method, target, { body, tunnel: true, grant, headers: { ...LIES, ...phone } });
      expect([target, res.status, await code(res)]).toEqual([target, 403, "home_files_elsewhere"]);
    }
    expectUntouched();
  });

  test("a guest and a node credential never reach the routes", async () => {
    const grant = await bench.unlock();
    const now = Date.now();
    bench.db.run("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at) VALUES ('dev-g', 'guest', ?, ?, ?)", [hashToken("guest-session"), now, now]);
    const guest = await bench.knock("GET", list(bench.home), { peer: "192.168.1.8", grant, headers: { cookie: `${SESSION_COOKIE}=guest-session` } });
    expect([guest.status, await code(guest)]).toEqual([403, "guest_forbidden"]);
    const phone = pairOwnerPhone();
    markNodeDevice(bench.db, "dev-1", null, "learned");
    const node = await bench.knock("GET", list(bench.home), { peer: "100.64.0.3", grant, headers: phone });
    expect([node.status, await code(node)]).toEqual([403, "node_scope"]);
  });

  test("the phone cannot unlock, even relaying a signature the app made", async () => {
    const res = await bench.knock("POST", "/api/home-files/unlock", { body: {}, signed: true, peer: "192.168.1.7", headers: pairOwnerPhone() });
    expect([res.status, await code(res)]).toEqual([403, "home_files_elsewhere"]);
  });

  test("the recovery hatch TOPICS_AUTH_OFF does not open the home folder", async () => {
    const previous = process.env.TOPICS_AUTH_OFF;
    process.env.TOPICS_AUTH_OFF = "1";
    try {
      const res = await bench.knock("GET", list(bench.home), { peer: "192.168.1.7", grant: await bench.unlock() });
      expect([res.status, await code(res)]).toEqual([403, "home_files_elsewhere"]);
    } finally {
      if (previous === undefined) delete process.env.TOPICS_AUTH_OFF; else process.env.TOPICS_AUTH_OFF = previous;
    }
  });
});

describe("HOME-FILE-05: an agent on this machine gains nothing", () => {
  const AGENT = { "x-daemon-token": "d".repeat(64) };

  test("loopback and the interface mark are not enough: every route stays locked", async () => {
    for (const [method, target, body] of everyRoute(bench.home)) {
      const res = await bench.knock(method, target, { body, headers: { origin: "tauri://localhost" } });
      expect([target, res.status, await code(res)]).toEqual([target, 403, "home_files_locked"]);
    }
    expectUntouched();
  });

  test("without the app's signature nothing unlocks, whatever the caller declares", async () => {
    const res = await bench.knock("POST", "/api/home-files/unlock", { body: {}, headers: { origin: "tauri://localhost" } });
    expect([res.status, await code(res)]).toEqual([403, "person_only"]);
    const forged = await bench.knock("POST", "/api/home-files/unlock", { body: {}, headers: { "X-Topics-Person-Signature": `${Date.now()}.${"a".repeat(32)}.AAAA` } });
    expect([forged.status, await code(forged)]).toEqual([403, "person_only"]);
  });

  test("where no key was ever registered it stays locked: there is no unsigned regime here", async () => {
    clearTestKey();
    const res = await bench.knock("POST", "/api/home-files/unlock", { body: {} });
    expect([res.status, await code(res)]).toEqual([403, "person_only"]);
  });

  test("an agent's credential is refused even beside a good signature or a good grant", async () => {
    const unlock = await bench.knock("POST", "/api/home-files/unlock", { body: {}, signed: true, headers: AGENT });
    expect([unlock.status, await code(unlock)]).toEqual([403, "person_only"]);
    const read = await bench.knock("GET", list(bench.home), { grant: await bench.unlock(), headers: AGENT });
    expect([read.status, await code(read)]).toEqual([403, "home_files_locked"]);
  });

  test("a made-up grant, an idle one and a withdrawn one open nothing", async () => {
    const ask = async (grant: string) => bench.knock("GET", list(bench.home), { grant });
    expect(await code(await ask("f".repeat(64)))).toBe("home_files_locked");
    const grant = await bench.unlock();
    expect((await ask(grant)).status).toBe(200);
    bench.now.value += 12 * 3_600_000 + 1;
    expect(await code(await ask(grant))).toBe("home_files_locked");
    const next = await bench.unlock();
    expect((await bench.knock("POST", "/api/home-files/lock", { body: {}, grant: next })).status).toBe(200);
    expect(await code(await ask(next))).toBe("home_files_locked");
  });
});

describe("HOME-FILE-01: the root is the home folder, and the project boundary did not move", () => {
  test("the two boundaries are strangers: neither file reaches for the other's", () => {
    expect(readFileSync(join(import.meta.dir, "home-files.ts"), "utf8")).not.toContain("resolveProjectPath");
    expect(readFileSync(join(import.meta.dir, "..", "utils.ts"), "utf8")).not.toContain("home-files");
  });

  test("the home folder open in a tab, and a file of it, do not become a project", async () => {
    await bench.unlock();
    const file = join(bench.home, "Documents", "notes.txt");
    const panes = [{ id: "__home-files__", type: "home-files" }, { id: `__home-file:${q(file)}__`, type: "home-file", title: "notes.txt" }];
    bench.db.run("INSERT INTO ui_state (key, value) VALUES ('home-file-panes', ?)", [JSON.stringify({ panes })]);
    const ctx = createAppContext(bench.base);
    for (const path of [bench.home, file, join(bench.home, "Projects")]) expect([path, ctx.resolveProjectPath(path)]).toEqual([path, null]);
    // The same context does accept a real project: the refusals above are about these paths.
    bench.db.run("INSERT INTO ui_state (key, value) VALUES ('a-project', ?)", [JSON.stringify({ id: `project:${join(bench.home, "Projects")}` })]);
    expect(createAppContext(bench.base).resolveProjectPath(join(bench.home, "Projects"))).toBe(join(bench.home, "Projects"));
  });

  test("outside the home folder nothing is listed, read, written, moved or searched", async () => {
    const out = join(bench.outside, "secret.txt");
    const inside = join(bench.home, "Documents", "notes.txt");
    const attempts: Call[] = [
      ["GET", list(bench.outside)], ["GET", list("/")], ["GET", list(bench.base)],
      ["GET", list(`${bench.home}/../outside`)], ["GET", list(`${bench.home}-sibling`)],
      ["GET", list("relative")], ["GET", list(`${bench.home}\0/x`)],
      ["GET", content(out)], ["GET", raw(out)], ["GET", thumbnail(out)],
      ["GET", `/api/home-files/search?q=secret&path=${q(bench.outside)}`],
      ["PUT", "/api/home-files/content", { path: out, content: "taken", version: "x" }],
      ["POST", "/api/home-files/create", { path: join(bench.outside, "new.txt"), kind: "file" }],
      ["POST", "/api/home-files/move", { from: inside, to: join(bench.outside, "notes.txt") }],
      ["POST", "/api/home-files/move", { from: out, to: join(bench.home, "secret.txt") }],
      ["POST", "/api/home-files/copy", { from: out, to: join(bench.home, "secret.txt") }],
      ["POST", "/api/home-files/copy", { from: inside, to: join(bench.outside, "notes.txt") }],
      ["POST", "/api/home-files/reveal", { path: out }],
    ];
    for (const [method, target, body] of attempts) {
      const res = await bench.app(method, target, body);
      expect([target, res.status, await code(res)]).toEqual([target, 403, "outside_home"]);
    }
    const trashed = await outcome("/api/home-files/trash", { paths: [out] });
    expect([trashed.done, trashed.failed[0]!.code]).toEqual([[], "outside_home"]);
    expect(readFileSync(out, "utf8")).toBe("outside-marker\n");
    expect(readdirSync(bench.outside)).toEqual(["secret.txt"]);
    expectUntouched();
  });

  test("the home folder itself is neither moved nor thrown away", async () => {
    expect((await outcome("/api/home-files/trash", { paths: [bench.home] })).failed).toHaveLength(1);
    expect((await bench.app("POST", "/api/home-files/move", { from: bench.home, to: join(bench.home, "Documents", "x") })).status).toBe(403);
    expectUntouched();
  });
});

describe("HOME-FILE-03: the real path decides, at every call", () => {
  test("a link that leads out is listed, and nothing behind it is reachable", async () => {
    const docs = join(bench.home, "Documents");
    expect((await listing(docs)).entries.find((e) => e.name === "way-out")).toMatchObject({ kind: "link", outside: true });
    for (const [method, target, body] of [
      ["GET", list(join(docs, "way-out"))],
      ["GET", content(join(docs, "innocent.txt"))],
      ["GET", content(join(docs, "way-out", "secret.txt"))],
      ["GET", raw(join(docs, "innocent.txt"))],
      ["PUT", "/api/home-files/content", { path: join(docs, "innocent.txt"), content: "taken", version: "x" }],
      ["POST", "/api/home-files/create", { path: join(docs, "way-out", "new.txt"), kind: "file" }],
      ["POST", "/api/home-files/move", { from: join(docs, "notes.txt"), to: join(docs, "way-out", "notes.txt") }],
      ["POST", "/api/home-files/reveal", { path: join(docs, "innocent.txt") }],
    ] as Call[]) {
      const res = await bench.app(method, target, body);
      expect([target, res.status, await code(res)]).toEqual([target, 403, "outside_home"]);
    }
    expect(readdirSync(bench.outside)).toEqual(["secret.txt"]);
    expect(readFileSync(join(bench.outside, "secret.txt"), "utf8")).toBe("outside-marker\n");
  });

  test("a folder swapped for a link between two calls is judged again", async () => {
    const dir = join(bench.home, "Projects", "site");
    mkdirSync(dir);
    writeFileSync(join(dir, "secret.txt"), "mine\n");
    expect((await bench.app("GET", content(join(dir, "secret.txt"), "&confirmed=1"))).status).toBe(200);
    rmSync(dir, { recursive: true });
    symlinkSync(bench.outside, dir, "dir");
    const res = await bench.app("GET", content(join(dir, "secret.txt"), "&confirmed=1"));
    expect([res.status, await code(res)]).toEqual([403, "outside_home"]);
  });

  test("throwing a link away takes the link, never what it leads to", async () => {
    expect((await outcome("/api/home-files/trash", { paths: [join(bench.home, "Documents", "way-out")] })).done).toHaveLength(1);
    expect(existsSync(join(bench.home, "Documents", "way-out"))).toBe(false);
    expect(readdirSync(bench.outside)).toEqual(["secret.txt"]);
  });

  test("showing a file selects it and never starts anything, an application included", async () => {
    const app = join(bench.home, "Projects", "Tool.app");
    mkdirSync(join(app, "Contents"), { recursive: true });
    symlinkSync(app, join(bench.home, "Documents", "tool"), "dir");
    for (const path of [app, join(bench.home, "Documents", "tool"), join(bench.home, "Documents", "notes.txt")]) {
      expect((await bench.app("POST", "/api/home-files/reveal", { path })).status).toBe(200);
    }
    for (const command of bench.asked) expect(command.slice(0, 2)).toEqual(["open", "-R"]);
    expect(bench.asked[1]![2]).toBe(app);
  });

  test("the settings panel is a fixed address, never one the caller writes", async () => {
    expect((await bench.app("POST", "/api/home-files/permission-panel", { panel: "file:///Applications/Tool.app" })).status).toBe(400);
    expect(bench.asked).toEqual([]);
    expect((await bench.app("POST", "/api/home-files/permission-panel", { panel: "files" })).status).toBe(200);
    expect(bench.asked[0]![1]).toStartWith("x-apple.systempreferences:");
  });
});

describe("HOME-FILE-04: the Trash with an undo, and nothing overwritten in silence", () => {
  const notes = () => join(bench.home, "Documents", "notes.txt");

  test("a file goes to the Trash whole and the undo puts it back", async () => {
    const { done } = await outcome("/api/home-files/trash", { paths: [notes()] });
    expect(existsSync(notes())).toBe(false);
    expect(readFileSync(join(bench.home, ".Trash", "notes.txt"), "utf8")).toBe("hello\n");
    expect((await outcome("/api/home-files/restore", { ids: done.map((d) => d.id) })).failed).toEqual([]);
    expect(readFileSync(notes(), "utf8")).toBe("hello\n");
  });

  test("the undo does not cover a file born in the meantime", async () => {
    const { done } = await outcome("/api/home-files/trash", { paths: [notes()] });
    writeFileSync(notes(), "newer\n");
    const back = await outcome("/api/home-files/restore", { ids: [done[0]!.id] });
    expect(back.failed[0]!.code).toBe("exists");
    expect(readFileSync(notes(), "utf8")).toBe("newer\n");
    expect(readFileSync(join(bench.home, ".Trash", "notes.txt"), "utf8")).toBe("hello\n");
  });

  test("a refused Trash leaves the file where it was: never a definitive delete", async () => {
    bench.close();
    bench = await homeBench({ trash: async () => ({ ok: false, error: "no trash here" }) });
    const res = await outcome("/api/home-files/trash", { paths: [notes()] });
    expect([res.done.length, res.failed.length]).toEqual([0, 1]);
    expect(readFileSync(notes(), "utf8")).toBe("hello\n");
  });

  test("move, copy and create on a taken name answer 409 and change neither", async () => {
    const other = join(bench.home, "Projects", "notes.txt");
    const taken = join(bench.home, "Projects", "taken");
    writeFileSync(other, "other\n");
    mkdirSync(taken);
    writeFileSync(join(taken, "inside.txt"), "kept\n");
    for (const [target, body] of [
      ["/api/home-files/move", { from: notes(), to: other }],
      ["/api/home-files/copy", { from: notes(), to: other }],
      ["/api/home-files/create", { path: other, kind: "file" }],
      ["/api/home-files/create", { path: taken, kind: "folder" }],
      ["/api/home-files/move", { from: join(bench.home, "Documents"), to: taken }],
    ] as [string, unknown][]) {
      const res = await bench.app("POST", target, body);
      expect([target, res.status, await code(res)]).toEqual([target, 409, "exists"]);
    }
    expect(readFileSync(notes(), "utf8")).toBe("hello\n");
    expect(readFileSync(other, "utf8")).toBe("other\n");
    expect(readFileSync(join(taken, "inside.txt"), "utf8")).toBe("kept\n");
  });

  test("a folder does not take the place of an empty one with the same name", async () => {
    const empty = join(bench.home, "Projects", "empty");
    mkdirSync(empty);
    const res = await bench.app("POST", "/api/home-files/move", { from: join(bench.home, "Documents"), to: empty });
    expect([res.status, await code(res)]).toEqual([409, "exists"]);
    expect([existsSync(notes()), readdirSync(empty)]).toEqual([true, []]);
  });

  test("the move itself refuses a taken name, with no check before it to race", () => {
    const late = join(bench.home, "Projects", "late.txt");
    writeFileSync(late, "late\n");
    expect(() => moveIfFree(notes(), late)).toThrow("exists");
    expect([readFileSync(notes(), "utf8"), readFileSync(late, "utf8")]).toEqual(["hello\n", "late\n"]);
  });

  test("saving over a file that changed on the disk is refused", async () => {
    const { version } = (await (await bench.app("GET", content(notes()))).json()) as { version: string };
    writeFileSync(notes(), "changed elsewhere\n");
    const res = await bench.app("PUT", "/api/home-files/content", { path: notes(), content: "mine\n", version });
    expect([res.status, await code(res)]).toEqual([409, "changed_on_disk"]);
    expect(readFileSync(notes(), "utf8")).toBe("changed elsewhere\n");
  });
});

describe("HOME-FILE-06: files with keys are listed, their content waits for a gesture", () => {
  test("the listing shows them and marks them", async () => {
    expect((await listing(join(bench.home, ".ssh"))).entries).toMatchObject([{ name: "id_ed25519", secret: true }]);
    expect((await listing(join(bench.home, "Projects"))).entries).toMatchObject([{ name: ".env", secret: true }]);
  });

  test("text, raw bytes and thumbnail are withheld; the text opens only on an explicit request", async () => {
    for (const path of [join(bench.home, ".ssh", "id_ed25519"), join(bench.home, "Projects", ".env")]) {
      for (const target of [content(path), raw(path), raw(path, "&confirmed=1"), thumbnail(path)]) {
        const res = await bench.app("GET", target);
        const text = await res.text();
        expect([target, res.status]).toEqual([target, 403]);
        expect(text).toContain("secret_file");
        expect(text).not.toContain("fixture-private-marker");
      }
      expect(await (await bench.app("GET", content(path, "&confirmed=1"))).text()).toContain("fixture-private-marker");
    }
  });

  test("a link with an innocent name to a file with keys is one of them", async () => {
    symlinkSync(join(bench.home, ".ssh", "id_ed25519"), join(bench.home, "Documents", "readme.txt"));
    const res = await bench.app("GET", content(join(bench.home, "Documents", "readme.txt")));
    expect([res.status, await code(res)]).toEqual([403, "secret_file"]);
  });

  test("Topics' own credentials do not open even on request", async () => {
    mkdirSync(join(bench.home, ".topics-secrets"));
    writeFileSync(join(bench.home, ".topics-secrets", "providers.json"), "fixture-private-marker");
    const res = await bench.app("GET", content(join(bench.home, ".topics-secrets", "providers.json"), "&confirmed=1"));
    expect([res.status, await code(res)]).toEqual([403, "secret_file"]);
  });
});
