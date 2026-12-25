/**
 * The switch of the rule on command lines: only the person turns it off, and
 * an agent cannot create the file behind it. Made-up HOME only.
 * @covers PERMPOL-13
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase } from "../db";
import { shellRefusal, switchPath, toolRefusal } from "../lib/shell-guard";
import { createAppContext } from "../utils";
import { createAppSettingsRouter } from "./app-settings";

const envKeys = ["HOME", "TOPICS_HOME", "TOPICS_DATA_DIR", "DATA_DIR", "APP_DATA_DIR"] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
let home: string;
let route: ReturnType<typeof createAppSettingsRouter>;

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "topics-command-guard-")));
  process.env.HOME = home;
  process.env.TOPICS_HOME = join(home, ".topics");
  process.env.TOPICS_DATA_DIR = join(home, "root");
  process.env.DATA_DIR = join(home, "root", "data");
  process.env.APP_DATA_DIR = join(home, "root", "app-data");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(join(home, ".topics"), { recursive: true });
  writeFileSync(join(home, ".ssh", "id_fake"), "made up\n");
  closeDatabase();
  route = createAppSettingsRouter(createAppContext(join(home, "root")));
});

afterAll(() => {
  closeDatabase();
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(home, { recursive: true, force: true });
});

async function call(method: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const url = new URL("http://x/api/command-guard");
  const req = new Request(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  return (await route(req, url, "/api/command-guard", method))!;
}

describe("the switch of the rule on commands", () => {
  test("an agent cannot turn it off, by the route or by the file", async () => {
    expect((await call("PUT", { enabled: false }, { authorization: "Bearer made-up" })).status).toBe(403);
    expect(existsSync(switchPath())).toBe(false);
    expect(shellRefusal("touch .topics/command-guard-off", home)).not.toBeNull();
    expect(toolRefusal("Write", { file_path: switchPath() }, home)).not.toBeNull();
  });

  test("off, command lines are not judged and file tools still are; on again by anyone", async () => {
    expect(shellRefusal("cat .ssh/id_fake", home)).not.toBeNull();
    mkdirSync(join(home, ".topics"), { recursive: true });
    writeFileSync(switchPath(), "off\n");
    expect(shellRefusal("cat .ssh/id_fake", home)).toBeNull();
    expect(toolRefusal("Read", { file_path: join(home, ".ssh", "id_fake") }, home)).not.toBeNull();
    expect(await (await call("GET")).json()).toEqual({ enabled: false });
    expect((await call("PUT", { enabled: true })).status).toBe(200);
    expect(shellRefusal("cat .ssh/id_fake", home)).not.toBeNull();
  });
});
