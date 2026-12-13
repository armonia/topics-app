/**
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudApi, setCloudApiBase, type CloudCredentials, type FetchLike } from "./api";
import { createCloudNodeClient } from "./node";

// With two login folders, the quota ranking can flip while a session is alive: every later call
// of that session must still go through the folder that created it.
let root: string, origin: string;
const git = (args: string[], cwd?: string) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
};
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cloud-bind-"));
  origin = join(root, "origin.git");
  const checkout = join(root, "co");
  git(["init", "--bare", "-q", "-b", "main", origin]);
  git(["clone", "-q", origin, checkout]);
  writeFileSync(join(checkout, "a.txt"), "x\n");
  git(["add", "."], checkout);
  git(["commit", "-q", "-m", "base"], checkout);
  git(["push", "-q", "origin", "main"], checkout);
  setCloudApiBase(null);
});
afterAll(() => { setCloudApiBase(null); rmSync(root, { recursive: true, force: true }); });

const fakeGit = async () => ({ code: 0, stdout: "ref: refs/heads/main\tHEAD\n", stderr: "" });

describe("account bound to the session", () => {
  test("events and stop use the folder that launched it, after the ranking flips", async () => {
    let best = "folder-a";
    const seen: Array<{ path: string; auth: string }> = [];
    const readLogin = async (pin?: string): Promise<CloudCredentials> => {
      const dir = pin ?? best;
      return { accessToken: `bearer-${dir}`, orgUuid: "o", accountId: dir };
    };
    const f: FetchLike = async (url, init) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      seen.push({ path, auth: String((init?.headers as Record<string, string>).Authorization) });
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (path === "/v1/environment_providers") return json({ environments: [{ environment_id: "env", kind: "anthropic_cloud", state: "active" }] });
      if (path === "/v1/sessions") return json({ id: "sess_1" });
      if (path.includes("/events") && init?.method !== "POST") return json({ data: [], has_more: false });
      return json({});
    };
    const dir = join(root, "state.json");
    const node = createCloudNodeClient({ api: new CloudApi(readLogin, f), repoPathOfTask: () => null, git: fakeGit, statePath: dir });
    const { runId } = await node.createRun({ body: { originTaskId: "abcdef1234567890", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/o/r" } });
    expect(seen.find((s) => s.path === "/v1/sessions")?.auth).toBe("Bearer bearer-folder-a");

    best = "folder-b";
    await node.readRun({ runId });
    await node.readRun({ runId });
    await node.cancelRun({ runId });
    const after = seen.filter((s) => s.path.startsWith("/v1/sessions/sess_1"));
    expect(after.length).toBeGreaterThan(2);
    for (const c of after) expect(c.auth).toBe("Bearer bearer-folder-a");

    // A new session goes to the folder that ranks first now.
    const second = await node.createRun({ body: { originTaskId: "fedcba0987654321", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/o/r" } });
    expect(second.runId).toBe("sess_1");
    expect(seen.filter((s) => s.path === "/v1/sessions").at(-1)?.auth).toBe("Bearer bearer-folder-b");
  });

  test("a restart keeps the folder: the persisted run carries it", async () => {
    let best = "folder-a";
    const seen: string[] = [];
    const readLogin = async (pin?: string): Promise<CloudCredentials> => ({ accessToken: `bearer-${pin ?? best}`, orgUuid: "o", accountId: pin ?? best });
    const f: FetchLike = async (url, init) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (path === "/v1/environment_providers") return json({ environments: [{ environment_id: "env", kind: "anthropic_cloud", state: "active" }] });
      if (path === "/v1/sessions") return json({ id: "sess_2" });
      if (path.includes("/events") && init?.method !== "POST") { seen.push(String((init?.headers as Record<string, string>).Authorization)); return json({ data: [], has_more: false }); }
      return json({});
    };
    const statePath = join(root, "state2.json");
    const mk = () => createCloudNodeClient({ api: new CloudApi(readLogin, f), repoPathOfTask: () => null, git: fakeGit, statePath });
    const b = { originTaskId: "1111111122222222", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/o/r" };
    const { runId } = await mk().createRun({ body: b });
    best = "folder-b";
    const reborn = mk();
    await reborn.createRun({ body: b });
    await reborn.readRun({ runId });
    await reborn.readRun({ runId });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((a) => a === "Bearer bearer-folder-a")).toBe(true);
  });

  test("concurrent environment lookups each get their own account", async () => {
    const readLogin = async (pin?: string): Promise<CloudCredentials> => {
      await new Promise((r) => setTimeout(r, pin === "A" ? 20 : 1));
      return { accessToken: `bearer-${pin}`, orgUuid: "o", accountId: pin };
    };
    const f: FetchLike = async (_url, init) => {
      const bearer = String((init?.headers as Record<string, string>).Authorization).replace("Bearer bearer-", "");
      return new Response(JSON.stringify({ environments: [{ environment_id: `env-of-${bearer}`, kind: "anthropic_cloud", state: "active" }] }), { status: 200 });
    };
    const api = new CloudApi(readLogin, f);
    const [a, b] = await Promise.all([api.defaultEnvironmentId("A"), api.defaultEnvironmentId("B")]);
    expect(a).toEqual({ id: "env-of-A", account: "A" });
    expect(b).toEqual({ id: "env-of-B", account: "B" });
  });
});
