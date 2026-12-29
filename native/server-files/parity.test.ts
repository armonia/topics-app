/**
 * The Rust files and git library against what Bun answered: the cases of the
 * contract (`tests/contract/files-cases.ts`), the recorded `golden-files.json`.
 *
 * Status, content type and body must be equal. The other headers belong to the
 * front (CORS, cache of the shell) and are judged by the contract, over HTTP.
 *
 *   cargo build --release --manifest-path native/server-files/Cargo.toml
 *   bun test ./native/server-files/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Case } from "../../tests/contract/cases";
import { filesFixturePaths, filesScenarios, writeFilesFixture } from "../../tests/contract/files-cases";
import { normalize, normalizeString, shapeOf, sortLists } from "../../tests/contract/normalize";
import { startDriver } from "./driver";
import { gitEnv } from "../../tests/setup/bun-test-preload";

/** Routes of the slice that stay in Bun: they need the database or a model. Anything else unanswered is a failure. */
const STAYS_IN_BUN = [
  "/api/projects", "/api/topics", "/api/test/seed-message", "/api/context-upload", "/api/context-file", "/api/messages/",
  "/api/open", "/api/disk-space", "/api/readable-view", "/api/tool-phrase", "/api/git/ai-commit-message",
];

const golden = JSON.parse(readFileSync(join(import.meta.dir, "../../tests/contract/golden-files.json"), "utf8")) as
  Record<string, { status: number; headers: Record<string, string>; body: unknown }>;

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-")));
const home = join(root, "home");
const dataDir = join(root, "data");
let driver: ReturnType<typeof startDriver>;

beforeAll(() => {
  for (const dir of [home, dataDir]) mkdirSync(dir, { recursive: true });
  const fixture = writeFilesFixture({ home });
  // The environment of the server under contract: no identity, no system trash of the person.
  const env = { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: join(home, ".local/share"), TZ: "UTC", LANG: process.env.LANG };
  driver = startDriver({
    projects: [fixture.repo, fixture.plain],
    backups: join(dataDir, ".backups"),
    uploads: join(dataDir, "uploads"),
    appData: join(root, "app-data"),
    mediaDirs: [join(dataDir, "uploads")],
  }, env);
});

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

test("the tree lists names in the order of `localeCompare`, as the Bun server sorts them", async () => {
  const names = ["a", "B", "Zed", "zeta", "_x", "-y", ".env", "a-b", "a_b", "a.b", "a b", "a1", "a10", "a2", "é", "e", "f", "Èlan", "README.md", "readme2", "(x)", "[y]", "@z", "#h", "+p", "~t", "$d"];
  const dir = join(home, "projects/files/order");
  mkdirSync(dir, { recursive: true });
  for (const name of names) writeFileSync(join(dir, name), "");
  const reply = await driver.request("GET", `/api/files?path=${encodeURIComponent(dir)}`);
  const listed = (JSON.parse(reply!.body.toString()) as Array<{ name: string }>).map((n) => n.name);
  rmSync(dir, { recursive: true });
  expect(listed).toEqual([...names].sort((a, b) => a.localeCompare(b)));
});

test("the file changed last is the one Bun names, past lockfiles and logs", async () => {
  const dir = join(home, "projects/files/latest");
  mkdirSync(join(dir, "src"), { recursive: true });
  const age = ["old.md", "src/edited.ts", "bun.lock", "Cargo.lock", "server.log", "app.tsbuildinfo"];
  for (const [minute, name] of age.entries()) {
    writeFileSync(join(dir, name), name);
    utimesSync(join(dir, name), 1_700_000_000 + minute * 60, 1_700_000_000 + minute * 60);
  }
  const ask = async (more: string) => JSON.parse((await driver.request("GET", `/api/files/flat?path=${encodeURIComponent(dir)}${more}`))!.body.toString());
  const { files } = (await ask("")) as { files: string[] };
  const { latest } = await ask("&latest=1");
  rmSync(dir, { recursive: true });
  expect(latest.path).toBe("src/edited.ts");
  expect(files).toContain("bun.lock");
  expect(latest.at).toBeCloseTo(1_700_000_060_000, 0);
});

test("a checkout is listed as Bun lists it: tracked first, ignored folders never, a cut list said", async () => {
  const dir = join(home, "projects/files/checkout");
  const write = (path: string) => { mkdirSync(join(dir, path, ".."), { recursive: true }); writeFileSync(join(dir, path), ""); };
  write("server.ts");
  write("build/tracked.ts");
  writeFileSync(join(dir, ".gitignore"), "public/assets/\n");
  Bun.spawnSync(["git", "-C", dir, "init", "-q"], { env: gitEnv() });
  Bun.spawnSync(["git", "-C", dir, "add", "-f", ".gitignore", "server.ts", "build/tracked.ts"], { env: gitEnv() });
  for (const path of ["public/assets/out.js", "notes/new.md", "vendor/lib/own.ts"]) write(path);
  Bun.spawnSync(["git", "-C", join(dir, "vendor/lib"), "init", "-q"], { env: gitEnv() });
  const ask = async (max: number) => JSON.parse((await driver.request("GET", `/api/files/flat?path=${encodeURIComponent(dir)}&maxFiles=${max}`))!.body.toString());
  const whole = await ask(100);
  const cut = await ask(3);
  rmSync(dir, { recursive: true });
  expect([...whole.files].sort()).toEqual([".gitignore", "build/tracked.ts", "notes/new.md", "server.ts", "vendor/lib/own.ts"]);
  expect(whole.truncated).toBeUndefined();
  expect([...cut.files].sort()).toEqual([".gitignore", "build/tracked.ts", "server.ts"]);
  expect(cut.truncated).toBe(true);
});

describe("files and git, Rust against the record of Bun", () => {
  const names = filesScenarios({ home: "/unused" }, filesFixturePaths("/unused")).map((c) => c.name);
  let cases: Case[];
  for (const [i, name] of names.entries()) {
    test(name, async () => {
      cases ??= filesScenarios({ home }, filesFixturePaths(home));
      const c = cases[i]!;
      const stays = STAYS_IN_BUN.some((path) => c.path.startsWith(path));
      const body = c.body === undefined ? undefined : typeof c.body === "string" ? c.body : JSON.stringify(c.body);
      const reply = await driver.request(c.method, c.path, c.headers, body, c.form?.());
      expect(reply === null, `${c.method} ${c.path}`).toBe(stays);
      if (!reply) return;

      const expected = golden[`${c.method} ${name}`]!;
      const type = reply.headers["content-type"] ?? "";
      const scratch = [home, dataDir, root];
      let got: unknown;
      if (type.includes("json")) {
        const parsed = JSON.parse(reply.body.toString());
        c.keep?.(parsed);
        got = c.match === "value" ? normalize(c.unordered ? sortLists(parsed) : parsed, scratch) : c.match === "shape" ? shapeOf(parsed) : Object.keys(parsed).sort();
      } else {
        const text = reply.body.toString();
        got = c.match === "value" ? normalizeString(text, scratch) : text ? "<text>" : "";
      }
      expect({ status: reply.status, type, body: got }).toEqual({ status: expected.status, type: expected.headers["content-type"] ?? "", body: expected.body });
    }, 30_000);
  }
});
