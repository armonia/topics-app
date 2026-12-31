/**
 * @covers MACHINE-07
 *
 * Attachments copied to the receiver ahead of a switch: a file already there
 * with the same size and hash is not shipped again, one that differs is.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrimaryRole } from "../../scripts/lib/db/primary-role";
import { localReceiver } from "./primary-switch-test-support";
import { DB_NAME, writeIncomingChunk } from "./primary-switch";

const PRECOPY_DIR = "primary-precopy";

/** Whether this system lets the process create file links (Windows without the privilege does not). */
function canLinkFiles(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "primary-precopy-probe-"));
  try {
    writeFileSync(join(dir, "a"), "x");
    symlinkSync(join(dir, "a"), join(dir, "b"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const linksAllowed = canLinkFiles();
import { runPrimarySwitch } from "../services/primary-switch-run";

const roots: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function computer(label: string) {
  const root = mkdtempSync(join(tmpdir(), `primary-precopy-${label}-`));
  roots.push(root);
  const stateDir = join(root, "state");
  const dataDir = join(stateDir, "data");
  const appDataDir = join(root, "app-data");
  const projectsDir = join(root, "claude-projects");
  for (const d of [dataDir, appDataDir, projectsDir]) mkdirSync(d, { recursive: true });
  return { stateDir, dataDir, appDataDir, projectsDir, dbPath: join(dataDir, DB_NAME), secretsDir: join(stateDir, ".topics-secrets") };
}
type Computer = ReturnType<typeof computer>;

const put = (path: string, content: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

/** Runs a switch and returns the names of the files whose bytes were uploaded. */
async function move(from: Computer, to: Computer, withLookup = true, refusal?: string) {
  const db = new Database(from.dbPath);
  open.push(db);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, topic_id TEXT, body TEXT);
    CREATE TABLE claude_code_sessions (session_key TEXT PRIMARY KEY, claude_session_id TEXT);`);
  db.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8"));
  const role = createPrimaryRole({ db, stateFile: join(from.appDataDir, "primary-state.json"), localMachineId: () => "m-old", log: () => {} });
  role.adopt({ primaryMachineId: "m-old", epoch: 1 });
  const uploaded = new Set<string>();
  const logged: string[] = [];
  const receiver = localReceiver(to, { hostname: "new-host" });
  const report = await runPrimarySwitch({
    db, stateDir: from.stateDir, secretsDir: from.secretsDir, appDataDir: from.appDataDir, projectsDir: from.projectsDir,
    dataDir: from.dataDir, role, localMachineId: "m-old", target: { id: "m-new", hostname: "new-host", name: "server" },
    drain: () => {}, undrain: () => {}, stillWorking: () => [], park: async () => {}, setFence: () => {},
    upload: async (name, offset, bytes) => { uploaded.add(name); writeIncomingChunk(to.stateDir, name, offset, bytes); },
    ...receiver,
    ...(withLookup ? {} : { alreadyThere: undefined }),
    ...(refusal ? { alreadyThere: async (_files: unknown, note?: (line: string) => void) => { note?.(refusal); return []; } } : {}),
    restartSelf: () => {}, sleep: async () => {}, pollMs: 0, chunkBytes: 4096, log: (line: string) => { logged.push(line); },
  });
  expect(report.outcome).toBe("switched");
  return { uploaded: [...uploaded], report, logged };
}

describe("primary switch: files copied ahead of time", () => {
  test("a pre-copied file with the same hash is not shipped, a different one is, and both arrive intact", async () => {
    const from = computer("old"); const to = computer("new");
    put(join(from.appDataDir, "media", "same.png"), "same bytes");
    put(join(from.appDataDir, "media", "changed.png"), "new bytes!");
    put(join(from.appDataDir, "media", "missing.png"), "never copied");
    put(join(to.stateDir, PRECOPY_DIR, "media", "same.png"), "same bytes");
    put(join(to.stateDir, PRECOPY_DIR, "media", "changed.png"), "old bytes!");
    const { uploaded } = await move(from, to);
    expect(uploaded).toContain("media/changed.png");
    expect(uploaded).toContain("media/missing.png");
    expect(uploaded).not.toContain("media/same.png");
    for (const f of ["same.png", "changed.png", "missing.png"]) {
      expect(readFileSync(join(to.appDataDir, "media", f), "utf-8")).toBe(readFileSync(join(from.appDataDir, "media", f), "utf-8"));
    }
  });

  test("a file already in the receiver's own media folder is adopted, a changed one is replaced and set aside", async () => {
    const from = computer("old"); const to = computer("new");
    put(join(from.appDataDir, "media", "same.png"), "same bytes");
    put(join(from.appDataDir, "media", "changed.png"), "new bytes!");
    put(join(to.appDataDir, "media", "same.png"), "same bytes");
    put(join(to.appDataDir, "media", "changed.png"), "old bytes!");
    const { uploaded } = await move(from, to);
    expect(uploaded).not.toContain("media/same.png");
    expect(uploaded).toContain("media/changed.png");
    expect(readFileSync(join(to.appDataDir, "media", "same.png"), "utf-8")).toBe("same bytes");
    expect(readFileSync(join(to.appDataDir, "media", "changed.png"), "utf-8")).toBe("new bytes!");
    expect(readFileSync(join(to.appDataDir, "media", "changed.png.prima-2"), "utf-8")).toBe("old bytes!");
  });

  // Skipped, never silently green, where the system refuses to create links: the guard cannot be exercised there.
  test.skipIf(!linksAllowed)("a link in the receiver's media folder pointing outside the folder is never adopted", async () => {
    const from = computer("old"); const to = computer("new");
    const outside = mkdtempSync(join(tmpdir(), "primary-precopy-outside-"));
    roots.push(outside);
    put(join(from.appDataDir, "media", "file-link.png"), "same bytes");
    put(join(from.appDataDir, "media", "dir-link", "inner.png"), "same bytes");
    put(join(outside, "target.png"), "same bytes");
    put(join(outside, "inner.png"), "same bytes");
    mkdirSync(join(to.appDataDir, "media"), { recursive: true });
    symlinkSync(join(outside, "target.png"), join(to.appDataDir, "media", "file-link.png"), "file");
    symlinkSync(outside, join(to.appDataDir, "media", "dir-link"), "junction");
    expect(lstatSync(join(to.appDataDir, "media", "file-link.png")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(to.appDataDir, "media", "dir-link")).isSymbolicLink()).toBe(true);
    const { uploaded } = await move(from, to);
    expect(uploaded).toContain("media/file-link.png");
    expect(uploaded).toContain("media/dir-link/inner.png");
  });

  test("a receiver that cannot answer the lookup gets everything", async () => {
    const from = computer("old"); const to = computer("new");
    put(join(from.appDataDir, "media", "same.png"), "same bytes");
    put(join(to.stateDir, PRECOPY_DIR, "media", "same.png"), "same bytes");
    const { uploaded } = await move(from, to, false);
    expect(uploaded).toContain("media/same.png");
  });
});

describe("primary switch: a refused lookup of pre-copied files", () => {
  test("shows up in the switch report and in the log", async () => {
    const from = computer("old"); const to = computer("new");
    put(join(from.appDataDir, "media", "a.png"), "bytes");
    const { report, logged } = await move(from, to, true, "lookup of pre-copied files refused (HTTP 403)");
    expect(report.lookupNote).toContain("HTTP 403");
    expect(logged.join(" ")).toContain("lookup of pre-copied files refused (HTTP 403)");
  });

  test("is reported to the caller and not turned into a silent empty answer", async () => {
    const { primaryTransport } = await import("../routes/primary-switch-trigger");
    const refuse = (async () => new Response("no", { status: 403 })) as unknown as typeof fetch;
    const notes: string[] = [];
    const have = await primaryTransport("https://node.test", "tok", refuse).alreadyThere([{ name: "media/a.png", size: 1, sha256: "x", mtimeMs: 0 }], (l) => notes.push(l));
    expect(have).toEqual([]);
    expect(notes.join(" ")).toContain("HTTP 403");
  });
});
