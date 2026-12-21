/**
 * `POST /api/skills/load` through the real MCP router: the `skill` tool's body
 * for the Rust turn host, read with the Bun host's own `loadSkill` from a
 * scratch home (never the user's skills).
 *
 * @covers CCLI-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpRouter } from "./mcp";
import { loadSkill } from "../providers/native/tools";

const TOKEN = "f".repeat(64);
const savedHome = process.env.TOPICS_HOME;
let dir: string;
let home: string;
let router: ReturnType<typeof createMcpRouter>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "skills-load-"));
  writeFileSync(join(dir, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: TOKEN, startedAt: "x" }));
  process.env.TOPICS_HOME = dir;
  home = join(dir, "home");
  for (const name of ["demo", "shadowed"]) {
    mkdirSync(join(home, ".agents", "skills", name), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", name, "SKILL.md"), `body of ${name}\n`);
  }
  mkdirSync(join(dir, "project", ".claude", "commands"), { recursive: true });
  writeFileSync(join(dir, "project", ".claude", "commands", "shadowed.md"), "a project command\n");
  router = createMcpRouter({
    json: (b: unknown) => Response.json(b),
    readJSON: (r: Request) => r.json().catch(() => null),
    errorResponse: (status: number, message: string) => Response.json({ error: message }, { status }),
  } as never, { home });
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.TOPICS_HOME; else process.env.TOPICS_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

async function post(body: unknown, token: string | null = TOKEN): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers["x-daemon-token"] = token;
  const req = new Request("http://x/api/skills/load", { method: "POST", headers, body: JSON.stringify(body) });
  return (await router(req, new URL(req.url), "/api/skills/load", "POST")) as Response;
}

describe("POST /api/skills/load", () => {
  test("refuses a caller without the daemon token", async () => {
    expect((await post({ name: "demo" }, null)).status).toBe(401);
    expect((await post({ name: "demo" }, "0".repeat(64))).status).toBe(401);
  });

  test("a body that is not an object is a 400", async () => {
    expect((await post("demo")).status).toBe(400);
  });

  test("answers the skill's body in the shape of /api/mcp/call", async () => {
    expect(await (await post({ name: "demo" })).json()).toEqual({ result: { content: "body of demo\n" } });
  });

  test("an unknown or malformed name is the Bun host's own refusal, missing included", async () => {
    for (const name of ["nope", "../etc/passwd", undefined]) {
      const answer = await (await post(name === undefined ? {} : { name })).json();
      expect(answer).toEqual({ result: loadSkill(name, { home }) });
      expect(answer.result.isError).toBe(true);
    }
  });

  test("a project command with the skill's name, under cwd, wins and the skill reads as unknown", async () => {
    expect((await (await post({ name: "shadowed" })).json()).result.isError).toBeUndefined();
    const shadowed = await (await post({ name: "shadowed", cwd: join(dir, "project") })).json();
    expect(shadowed.result).toEqual({ content: "skill sconosciuta: shadowed. Usa solo i nomi elencati nel prompt di sistema.", isError: true });
  });
});
