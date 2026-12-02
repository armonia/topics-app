// @covers CTX-START-02
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { claudeProjectsHome } from "../memory/stores";
import { createHarnessStartupRouter } from "./harness-startup";

// Four-space indent, compact inner objects and a \u escape: a whole-object
// rewrite (`JSON.stringify(parsed, null, 2)`) changes all of them.
const ORIGINAL = `{
    "env": {"EDITOR": "vim", "LANG": "it_IT.UTF-8", "NOTE": "caff\\u00e8"},
    "permissions": {
        "allow": ["Bash(ls:*)", "Read"],
        "deny": [
            "WebFetch"
        ],
        "defaultMode": "auto"
    },
    "skillOverrides": {
        "docx": "off"
    },
    "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "/opt/bin/hello"}]}]},
    "theme": "dark"
}
`;

let root = "";
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
const settingsPath = () => join(root, "settings.json");
const settingsText = () => readFileSync(settingsPath(), "utf8");
const backupDir = () => join(root, "backups", "topics-harness");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harness-startup-"));
  process.env.CLAUDE_CONFIG_DIR = root;
  writeFileSync(settingsPath(), ORIGINAL);
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

type Role = "owner" | "guest";

const routerFor = (role: Role = "owner") => createHarnessStartupRouter({
  json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
  requestIdentity: () => ({ role, deviceId: null }),
});

async function call(method: "GET" | "POST", path: string, body?: unknown, role: Role = "owner", router = routerFor(role)): Promise<{ status: number; data: any }> {
  // Default deps: the config folder comes from CLAUDE_CONFIG_DIR, as in production.
  const url = new URL(`http://x${path}`);
  const init: RequestInit = { method };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = (await router(new Request(url, init) as never, url, url.pathname, method)) as Response;
  return { status: res.status, data: await res.json() };
}

const sw = (body: unknown, role: Role = "owner") => call("POST", "/api/harness-startup/switch", body, role);

describe("POST /api/harness-startup/switch", () => {
  test("a deny rule is added, then removed back to the original bytes", async () => {
    const off = await sw({ deny: "mcp__docs", on: false });
    expect(off.status).toBe(200);
    expect(off.data.settings.deny).toEqual(["WebFetch", "mcp__docs"]);
    expect(JSON.parse(settingsText()).permissions.deny).toEqual(["WebFetch", "mcp__docs"]);

    const on = await sw({ deny: "mcp__docs", on: true });
    expect(on.data.settings.deny).toEqual(["WebFetch"]);
    expect(settingsText()).toBe(ORIGINAL);
  });

  test("a skill in its three states: name only, command only, and on again (no override)", async () => {
    await sw({ skill: "plug:beta", state: "name-only" });
    expect(JSON.parse(settingsText()).skillOverrides).toEqual({ docx: "off", "plug:beta": "name-only" });

    const cmd = await sw({ skill: "plug:beta", state: "user-invocable-only" });
    expect(cmd.data.settings.skillOverrides).toEqual({ docx: "off", "plug:beta": "user-invocable-only" });

    const on = await sw({ skill: "plug:beta", state: "on" });
    expect(on.data.settings.skillOverrides).toEqual({ docx: "off" });
    expect(settingsText()).toBe(ORIGINAL);
  });

  test("every other key stays byte-identical", async () => {
    await sw({ deny: "mcp__docs", on: false });
    await sw({ skill: "alpha", state: "name-only" });
    const expected = ORIGINAL
      .replace('"WebFetch"\n        ]', '"WebFetch",\n            "mcp__docs"\n        ]')
      .replace('"docx": "off"\n', '"docx": "off",\n        "alpha": "name-only"\n');
    expect(settingsText()).toBe(expected);
  });

  test("a backup copy of the file as it was is kept before each write", async () => {
    await sw({ deny: "Bash", on: false });
    const backups = readdirSync(backupDir());
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^settings\.json\..+\.bak$/);
    expect(readFileSync(join(backupDir(), backups[0]!), "utf8")).toBe(ORIGINAL);
    // No temporary file left next to the settings.
    expect(readdirSync(root).filter((f) => f.startsWith("settings.json"))).toEqual(["settings.json"]);
  });

  test("the new text replaces the file in one rename: a reader that opened it before still reads the whole old text", async () => {
    // Claude Code reads settings.json while it starts: an in-place write would
    // let it see a truncated or half-written file.
    const before = statSync(settingsPath()).ino;
    const reader = openSync(settingsPath(), "r");
    try {
      await sw({ deny: "mcp__docs", on: false });
      expect(readFileSync(reader, "utf8")).toBe(ORIGINAL);
    } finally {
      closeSync(reader);
    }
    expect(statSync(settingsPath()).ino).not.toBe(before);
    expect(JSON.parse(settingsText()).permissions.deny).toEqual(["WebFetch", "mcp__docs"]);
  });

  test("the write starts from the file as it is now, and the backup is the version it replaces", async () => {
    const router = routerFor();
    const shown = await call("GET", "/api/harness-startup", undefined, "owner", router);
    expect(shown.data.settings.deny).toEqual(["WebFetch"]);
    // After the page loaded, the CLI rewrote the file: another rule, another key, its own layout.
    const byCli = ORIGINAL.replace('"WebFetch"', '"WebFetch",\n            "Bash(curl:*)"').replace('"theme": "dark"', '"theme": "light"');
    writeFileSync(settingsPath(), byCli);

    const res = await call("POST", "/api/harness-startup/switch", { deny: "mcp__docs", on: false }, "owner", router);
    expect(res.status).toBe(200);
    expect(settingsText()).toBe(byCli.replace('"Bash(curl:*)"', '"Bash(curl:*)",\n            "mcp__docs"'));
    expect(res.data.settings.deny).toEqual(["WebFetch", "Bash(curl:*)", "mcp__docs"]);
    expect(readFileSync(res.data.backup, "utf8")).toBe(byCli);
  });

  test("a switch that changes nothing writes nothing", async () => {
    const res = await sw({ deny: "WebFetch", on: false });
    expect(res.data.changed).toBe(false);
    expect(existsSync(backupDir())).toBe(false);
    expect(settingsText()).toBe(ORIGINAL);
  });

  test("two switches in the same millisecond keep two copies: the first still holds the original", async () => {
    const sameInstant = createHarnessStartupRouter(
      { json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }), requestIdentity: () => ({ role: "owner", deviceId: null }) },
      { configHome: () => root, now: () => new Date("2026-12-02T21:00:00.000Z") },
    );
    await call("POST", "/api/harness-startup/switch", { deny: "Bash", on: false }, "owner", sameInstant);
    await call("POST", "/api/harness-startup/switch", { skill: "pdf", state: "name-only" }, "owner", sameInstant);
    expect(readdirSync(backupDir()).sort()).toEqual(["settings.json.2026-12-02T21-00-00-000Z-1.bak", "settings.json.2026-12-02T21-00-00-000Z.bak"]);
    expect(readFileSync(join(backupDir(), "settings.json.2026-12-02T21-00-00-000Z.bak"), "utf8")).toBe(ORIGINAL);
  });

  test("a settings file that is not valid JSON: 409 and no write", async () => {
    const broken = '{ "theme": "dark",, }\n';
    writeFileSync(settingsPath(), broken);
    const res = await sw({ deny: "mcp__docs", on: false });
    expect(res.status).toBe(409);
    expect(settingsText()).toBe(broken);
    expect(existsSync(backupDir())).toBe(false);
  });

  test("invalid input: 400 and no write", async () => {
    const bad = [
      { deny: "Bash(rm -rf:*)", on: false },
      { deny: "mcp__docs", on: "no" },
      { deny: "lowercase", on: false },
      { skill: "../escape", state: "name-only" },
      { skill: "alpha", state: "off" },
      {},
      "not json",
    ];
    for (const body of bad) expect((await sw(body)).status).toBe(400);
    expect(settingsText()).toBe(ORIGINAL);
  });

  test("a guest cannot change the user's settings", async () => {
    expect((await sw({ deny: "mcp__docs", on: false }, "guest")).status).toBe(403);
    expect(settingsText()).toBe(ORIGINAL);
  });

  test("no settings file yet: it is created with the one entry", async () => {
    rmSync(settingsPath());
    const res = await sw({ deny: "mcp__docs", on: false });
    expect(res.status).toBe(200);
    expect(JSON.parse(settingsText())).toEqual({ permissions: { deny: ["mcp__docs"] } });
  });
});

describe("GET /api/harness-startup", () => {
  function writeTranscript(session: string, withShape = true, folder = "-work-repo"): void {
    const dir = join(claudeProjectsHome(), folder);
    mkdirSync(dir, { recursive: true });
    const lines = [
      { type: "attachment", cwd: "/work/repo", attachment: { type: "instructions", files: [{ path: "/work/repo/CLAUDE.md", type: "Project", content: "# Rules\n- one\n- two\n" }] } },
      ...(withShape ? [{ type: "api-request-shape", shapeHash: "a", shape: { system: [{ type: "text", text: "You are the harness." }], tools: [{ name: "mcp__docs__search", description: "search", input_schema: {} }] } }] : []),
      { type: "api-request", id: "r", shapeHash: "a", timestamp: "2026-12-02T10:00:00.000Z", version: "2.1.334", params: { model: "m" }, tail: [] },
      { type: "assistant", requestRef: "r", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 0 } } },
    ];
    writeFileSync(join(dir, `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }

  test("the projects folder follows CLAUDE_CONFIG_DIR", () => {
    expect(claudeProjectsHome()).toBe(join(root, "projects"));
  });

  test("the latest measured session, the recent ones and the settings", async () => {
    writeTranscript("s-1");
    const { status, data } = await call("GET", "/api/harness-startup");
    expect(status).toBe(200);
    expect(data.harness).toBe("claude-code");
    expect(data.latest).toMatchObject({ session: "s-1", total: 100, estimated: false, cwd: "/work/repo" });
    expect(data.recent).toEqual([{ session: "s-1", at: "2026-12-02T10:00:00.000Z", total: 100, estimated: false, cwd: "/work/repo" }]);
    expect(data.settings).toEqual({ deny: ["WebFetch"], skillOverrides: { docx: "off" } });
    expect(data.recordedSince).toBe("2.1.334");
  });

  test("a session recorded under two project folders is listed once", async () => {
    writeTranscript("s-1");
    writeTranscript("s-1", true, "-work-link-to-repo");
    const { data } = await call("GET", "/api/harness-startup");
    expect(data.recent.map((r: { session: string }) => r.session)).toEqual(["s-1"]);
  });

  test("settings that are not valid JSON are said, never shown as empty settings", async () => {
    writeTranscript("s-1");
    expect((await call("GET", "/api/harness-startup")).data.settingsInvalid).toBe(false);
    writeFileSync(settingsPath(), '{ "theme": "dark",, }\n');
    const { data } = await call("GET", "/api/harness-startup");
    expect(data.settingsInvalid).toBe(true);
    expect(data.settings).toEqual({ deny: [], skillOverrides: {} });
  });

  test("a server known by an id keeps the name an older session learned, once switched off", async () => {
    const ID = "1a59c906-04da-521d-bda7-7f71b9f9e01c";
    writeTranscript("old");
    const oldFile = join(claudeProjectsHome(), "-work-repo", "old.jsonl");
    const delta = { type: "attachment", attachment: { type: "mcp_instructions_delta", addedNames: [ID], addedBlocks: [`## ${ID}\nClaude Docs: living docs.`] } };
    writeFileSync(oldFile, JSON.stringify(delta) + "\n" + readFileSync(oldFile, "utf8"));
    utimesSync(oldFile, new Date("2026-12-01T10:00:00Z"), new Date("2026-12-01T10:00:00Z"));
    writeTranscript("new");
    const { data } = await call("GET", "/api/harness-startup");
    expect(data.latest.session).toBe("new");
    expect(data.serverNames).toEqual({ [ID]: "Claude Docs" });
  });

  test("no transcript with a recorded request: latest is null, no zero", async () => {
    writeTranscript("old", false);
    const { data } = await call("GET", "/api/harness-startup");
    expect(data.latest).toBeNull();
    expect(data.recent).toEqual([]);
  });

  test("a session by id: unknown is 404, a path is 400", async () => {
    writeTranscript("s-1");
    expect((await call("GET", "/api/harness-startup?session=s-1")).data.latest.session).toBe("s-1");
    expect((await call("GET", "/api/harness-startup?session=nope")).status).toBe(404);
    expect((await call("GET", "/api/harness-startup?session=..%2Fx")).status).toBe(400);
  });
});
