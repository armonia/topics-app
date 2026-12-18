/**
 * The channel reliability script against the real tasks router (temporary DB, real HTTP):
 * red -> green -> red must leave ONE card, in review, with a question that says since when.
 *
 * @covers CHANNELS-04
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx } from "./tasks-test-support";

const SCRIPTS = join(import.meta.dir, "../../services/channels/scripts");
const PYTHON = process.platform === "win32" ? "python" : "python3"; // on Windows python3 is a Store stub
const db = freshDb();
const router = createTasksRouter(makeCtx(db, []));
const project = projectIdForPath("/proj/rel");
let server: ReturnType<typeof Bun.serve>;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "reliability-cycle-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const url = new URL(req.url);
      return (await router(req, url, url.pathname, req.method)) ?? new Response("no route", { status: 404 });
    },
  });
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const DRIVER = `
import json, sys
sys.path.insert(0, sys.argv[1])
import reliability
bad = [tuple(x) for x in json.loads(sys.argv[5])]
api = reliability.board_api(sys.argv[2], None)
print(chr(10).join(reliability.sync_board(bad, sys.argv[2], sys.argv[3], sys.argv[4], api)))
`;

async function sync(bad: Array<[string, string]>) {
  const state = join(dir, "state.json");
  const proc = Bun.spawn([PYTHON, "-I", "-c", DRIVER, SCRIPTS, `http://127.0.0.1:${server.port}`, project, state, JSON.stringify(bad)], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited, err).toBe(0);
  return out;
}

test("a red that returns after green is one card, back in review with its question", async () => {
  const red: Array<[string, string]> = [["turno_fermo", "1 turno fermo"]];
  const rows = () => db.prepare("SELECT status, human_ask FROM tasks").all() as Array<{ status: string; human_ask: string | null }>;
  await sync(red);
  expect(rows()).toHaveLength(1);
  expect(rows()[0].status).toBe("review");
  await sync(red); // still red: no duplicate
  expect(rows()).toHaveLength(1);
  await sync([]); // green closes it
  expect(rows()[0].status).toBe("done");
  await sync(red); // red again: the server reopens it in todo, the script puts it back in review
  const after = rows();
  expect(after).toHaveLength(1);
  expect(after[0].status).toBe("review");
  expect(after[0].human_ask).toContain("Rosso dal");
});
