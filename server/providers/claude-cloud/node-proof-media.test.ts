/**
 * A cloud session cannot attach a file to the card (no card tool there, measured
 * on card 648a1468): the screenshot and the .webm it commits under `proof/` come
 * back as attachments of the delivery, through `fetchMedia`.
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CloudApi, setCloudApiBase, type CloudEvent, type FetchLike } from "./api";
import { createCloudNodeClient } from "./node";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 7, 128]);

const sh = (args: string[], cwd?: string) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};

let root: string, origin: string, checkout: string, cloudWork: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cloud-node-"));
  origin = join(root, "origin.git");
  checkout = join(root, "checkout");
  cloudWork = join(root, "cloud");
  sh(["init", "--bare", "-q", "-b", "main", origin]);
  sh(["clone", "-q", origin, checkout]);
  writeFileSync(join(checkout, "a.txt"), "uno\n");
  sh(["add", "."], checkout);
  sh(["commit", "-q", "-m", "base"], checkout);
  sh(["push", "-q", "origin", "main"], checkout);
  setCloudApiBase("http://fake.test");
});
afterAll(() => { setCloudApiBase(null); rmSync(root, { recursive: true, force: true }); });

/** The fake cloud: creates the session, and when the test says "work" pushes a branch to origin. */
function fakeCloud() {
  const events: CloudEvent[] = [];
  let created: {
    session_context: { sources: Array<{ revision: string }>; outcomes: Array<{ git_info: { branches: string[] } }>; model: string };
    events: Array<{ data: { message: { content: string } } }>;
  } | null = null;
  const creates: string[] = [];
  const posts: string[] = [];
  const f: FetchLike = async (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (path === "/v1/environment_providers") return json({ environments: [{ environment_id: "env_x", kind: "anthropic_cloud", state: "active" }] });
    if (path === "/v1/sessions" && init?.method === "POST") { created = JSON.parse(String(init.body)); creates.push("session_n"); return json({ id: "session_n" }); }
    if (init?.method === "POST") posts.push(path);
    if (path === "/v1/sessions/session_n/archive") return json({});
    if (path.startsWith("/v1/sessions/session_n/events")) {
      if (init?.method === "POST") return json({});
      const after = new URL("http://x" + path).searchParams.get("after_id");
      const i = after ? events.findIndex((e) => e.uuid === after) + 1 : 0;
      const data = events.slice(i);
      return json({ data, has_more: false, ...(data.length ? { last_id: data.at(-1)!.uuid } : {}) });
    }
    return new Response("?", { status: 404 });
  };
  return {
    api: new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), f),
    events,
    creates,
    posts,
    branch: () => created!.session_context.outcomes[0].git_info.branches[0],
    model: () => created!.session_context.model,
    revision: () => created!.session_context.sources[0].revision,
    prompt: () => created!.events[0].data.message.content,
    /** `pushAs`: the name the session really pushes, when its harness gives it another one. */
    work(name?: string) {
      const pushAs = name ?? this.branch();
      rmSync(cloudWork, { recursive: true, force: true });
      sh(["clone", "-q", origin, cloudWork]);
      sh(["switch", "-q", "-c", pushAs], cloudWork);
      mkdirSync(join(cloudWork, "proof"), { recursive: true });
      writeFileSync(join(cloudWork, "proof/screenshot.png"), PNG);
      writeFileSync(join(cloudWork, "proof/video.webm"), WEBM);
      writeFileSync(join(cloudWork, "b.txt"), "fatto nel cloud\n");
      sh(["add", "."], cloudWork);
      sh(["commit", "-q", "-m", "lavoro cloud"], cloudWork);
      sh(["push", "-q", "origin", pushAs], cloudWork);
      return sh(["rev-parse", "HEAD"], cloudWork);
    },
  };
}

const body = { originTaskId: "648a1468aaaa", text: "Prova visiva", description: "", model: "claude-code:sonnet", effort: "low" };

describe("cloud node: visual proof committed by the session", () => {
  test("the delivery carries the png and the webm as attachments, byte for byte", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    expect(cloud.prompt()).toContain("proof/");
    await node.readRun({ runId });
    cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "r1", result: "Fatto." });
    const r = await node.readRun({ runId });
    expect(r.dispatchState).toBe("delivered");
    const proof = r.comments.find((c) => c.media?.length);
    expect(proof?.media?.map((p) => basename(p)).sort()).toEqual(["screenshot.png", "video.webm"]);
    const png = proof!.media!.find((p) => p.endsWith(".png"))!;
    expect(await node.fetchMedia!({ path: png })).toEqual(PNG);
    expect(await node.fetchMedia!({ path: "/etc/passwd" })).toBeNull();
  });
});
