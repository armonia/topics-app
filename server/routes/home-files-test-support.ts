/**
 * The home files routes as a request really meets them: the REAL access gate,
 * then the REAL router, on a fake home folder made for the test. Nothing here
 * reads the home of whoever runs the suite, and no window ever opens: the system
 * port records what it was asked instead of asking macOS.
 */
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { KeyObject } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { markViaTunnel } from "../lib/tunnel";
import { moveToTrashDir } from "../../scripts/lib/git/trash";
import type { HomeFilesSystem } from "../lib/home-files-system";
import { HOME_FILES_HEADER } from "../lib/home-files-grant";
import { createHomeDisk } from "../lib/home-files-thread";
import { createAccessGate } from "./access-gate";
import { createHomeFilesRouter } from "./home-files";

interface KnockOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Address of the socket's other end, as the kernel tells it. */
  peer?: string;
  tunnel?: boolean;
  signed?: boolean;
  grant?: string;
}

export interface HomeBench {
  base: string;
  /** The fake home folder. */
  home: string;
  /** Beside the home, outside it. */
  outside: string;
  db: Database;
  /** Commands the router asked of the system. */
  asked: string[][];
  now: { value: number };
  knock(method: string, target: string, opts?: KnockOptions): Promise<Response>;
  unlock(): Promise<string>;
  /** A call from the unlocked app. */
  app(method: string, target: string, body?: unknown): Promise<Response>;
  close(): void;
}

export const q = (path: string): string => encodeURIComponent(path);

/**
 * An empty database with the schema in place, made once and copied for every
 * bench: walking the migrations again for each test took longer than a test is
 * given on a loaded machine (6.3 s measured for one that touches no disk).
 */
let migrated: string | undefined;
function migratedDatabase(): string {
  if (migrated) return migrated;
  const dir = mkdtempSync(join(tmpdir(), "topics-home-files-db-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  initDatabase(join(import.meta.dir, "..", ".."), dir);
  closeDatabase();
  return (migrated = dir);
}

export async function homeBench(system: Partial<HomeFilesSystem> = {}): Promise<HomeBench> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "topics-home-files-")));
  const home = join(base, "home");
  const outside = join(base, "outside");
  for (const dir of [outside, join(home, "Documents"), join(home, "Projects"), join(home, ".ssh"), join(home, ".Trash")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "Documents", "notes.txt"), "hello\n");
  writeFileSync(join(home, ".ssh", "id_ed25519"), "fixture-private-marker\n");
  writeFileSync(join(home, "Projects", ".env"), "TOKEN=fixture-private-marker\n");
  writeFileSync(join(outside, "secret.txt"), "outside-marker\n");
  symlinkSync(join(outside, "secret.txt"), join(home, "Documents", "innocent.txt"));
  symlinkSync(outside, join(home, "Documents", "way-out"), "dir");

  closeDatabase();
  cpSync(migratedDatabase(), join(base, "db"), { recursive: true });
  const db = initDatabase(join(import.meta.dir, "..", ".."), join(base, "db")) as unknown as Database;
  // Off the root anchor: the test home's own file holds the key, on every platform.
  setRootAnchorForTests(null);
  clearTestKey();
  const key: KeyObject = (await enrollTestKey()).privateKey;
  const asked: string[][] = [];
  const now = { value: Date.now() };
  // The real threads, as in production, stopped with the bench.
  const disk = createHomeDisk();
  const router = createHomeFilesRouter(
    { db, json: (data: unknown, status = 200) => Response.json(data, { status }) } as never,
    {
      root: () => home,
      disk,
      now: () => now.value,
      system: {
        platform: "darwin",
        trash: async (path) => moveToTrashDir(path, join(home, ".Trash"), false),
        run: async (command) => { asked.push(command); return { code: 0, stdout: "" }; },
        thumbnail: async () => null,
        ...system,
      },
    },
  );
  const gate = createAccessGate({ corsAllowOrigin: () => "", ctx: { db } as never, identityByRequest: new WeakMap() });
  let grant: string | undefined;

  const bench: HomeBench = {
    base, home, outside, db, asked, now,
    async knock(method, target, opts = {}) {
      const req = await personRequest(method, target, {
        body: opts.body,
        headers: { host: "127.0.0.1:3333", ...INTERFACE_MARK, ...(opts.grant ? { [HOME_FILES_HEADER]: opts.grant } : {}), ...opts.headers },
        ...(opts.signed ? { key } : {}),
      });
      if (opts.tunnel) markViaTunnel(req);
      const url = new URL(req.url);
      const server = { requestIP: () => ({ address: opts.peer ?? "127.0.0.1", family: "IPv4", port: 5000 }) } as unknown as Server<never>;
      const refused = gate(req, server as never, url.pathname, method, true);
      if (refused) return refused;
      const res = await router(req, url, url.pathname, method);
      if (!res) throw new Error(`no route for ${method} ${target}`);
      return res;
    },
    async unlock() {
      const res = await bench.knock("POST", "/api/home-files/unlock", { body: {}, signed: true });
      if (res.status !== 200) throw new Error(`unlock ${res.status}: ${await res.text()}`);
      return ((await res.json()) as { grant: string }).grant;
    },
    async app(method, target, body) {
      grant ??= await bench.unlock();
      return bench.knock(method, target, { body, grant });
    },
    close() {
      disk.stop();
      clearTestKey();
      setRootAnchorForTests(undefined);
      closeDatabase();
      rmSync(base, { recursive: true, force: true });
    },
  };
  return bench;
}
