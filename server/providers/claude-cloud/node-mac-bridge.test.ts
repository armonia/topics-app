/**
 * BAR (d) of the Mac bridge (card d93e0267): a screenshot the cloud session asks
 * for is taken on this Mac and lands as a FILE in the card's thread, and the
 * session hears back. With a foreign token nothing is shot and the thread says
 * the request was refused.
 *
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudApi, setCloudApiBase, type CloudEvent, type FetchLike } from "./api";
import { createCloudNodeClient } from "./node";
import { createMacBridgeWiring } from "../../boot/mac-bridge-wiring";
import { bridgeConfig, issueCardToken } from "../../services/mac-bridge";

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "cloud-bridge-")); setCloudApiBase("http://fake.test"); });
afterAll(() => { setCloudApiBase(null); rmSync(root, { recursive: true, force: true }); });

function fakeCloud() {
  const events: CloudEvent[] = [];
  const sent: string[] = [];
  let prompt = "";
  const f: FetchLike = async (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (path === "/v1/environment_providers") return json({ environments: [{ environment_id: "env_x", kind: "anthropic_cloud", state: "active" }] });
    if (path === "/v1/sessions" && init?.method === "POST") {
      prompt = JSON.parse(String(init.body)).events[0].data.message.content;
      return json({ id: "session_b" });
    }
    if (path.startsWith("/v1/sessions/session_b/events")) {
      if (init?.method === "POST") {
        sent.push(JSON.parse(String(init.body)).events[0].message.content);
        return json({});
      }
      const after = new URL("http://x" + path).searchParams.get("after_id");
      const i = after ? events.findIndex((e) => e.uuid === after) + 1 : 0;
      const data = events.slice(i);
      return json({ data, has_more: false, ...(data.length ? { last_id: data.at(-1)!.uuid } : {}) });
    }
    return new Response("?", { status: 404 });
  };
  return { api: new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), f), events, sent, prompt: () => prompt };
}

const say = (uuid: string, text: string): CloudEvent => ({ type: "assistant", uuid, message: { content: [{ type: "text", text }] } } as CloudEvent);
const body = { originTaskId: "d93e0267cafe", originUrl: "https://github.com/acme/alpha.git", text: "Show the page", description: "Visual proof needed.", model: null, effort: null };
const fakeGit = async (args: string[]) => args[0] === "ls-remote" ? { code: 0, stdout: "ref: refs/heads/main\tHEAD\n", stderr: "" } : { code: 0, stdout: "", stderr: "" };

describe("(d) a screenshot asked by the cloud", () => {
  test("lands as a file in the card's thread, and the session is told", async () => {
    const cfg = bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home: root });
    const shots: string[] = [];
    const bridge = createMacBridgeWiring({
      stateDir: root, repoPathOfTask: () => null, cfg,
      shoot: async (url, out) => { shots.push(url); writeFileSync(out, "PNGDATA"); },
    })!;
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => null, git: fakeGit, bridge: bridge.cloud });
    const { runId } = await node.createRun({ body });
    const token = /token=([A-Za-z0-9_\-.]+)/.exec(cloud.prompt())![1]!;
    await node.readRun({ runId }); // the lane's first, empty report

    cloud.events.push(say("e1", `Taking the proof.\n[[mac-bridge screenshot token=${token} url=https://example.com/page]]`));
    const r = await node.readRun({ runId });
    expect(shots).toEqual(["https://example.com/page"]);
    const shot = r.comments.find((c) => c.media?.length);
    expect(shot).toBeDefined();
    const bytes = await node.fetchMedia({ path: shot!.media![0]! });
    expect(new TextDecoder().decode(bytes!)).toBe("PNGDATA");
    expect(cloud.sent.at(-1)).toContain("attached to the card's thread");
    // Nothing else on this Mac can be fetched through the same door.
    expect(await node.fetchMedia({ path: join(root, "elsewhere.png") })).toBeNull();
  });

  test("after a restart: the answered request is not shot again, the pending one is", async () => {
    const cfg = bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home: root });
    const shots: string[] = [];
    const bridge = createMacBridgeWiring({ stateDir: root, repoPathOfTask: () => null, cfg, shoot: async (url, out) => { shots.push(url); writeFileSync(out, "PNGDATA"); } })!;
    const cloud = fakeCloud();
    const parts = { api: cloud.api, repoPathOfTask: () => null, git: fakeGit, bridge: bridge.cloud, statePath: join(root, "restart-runs.json") };
    const { runId } = await createCloudNodeClient(parts).createRun({ body });
    const token = /token=([A-Za-z0-9_\-.]+)/.exec(cloud.prompt())![1]!;
    const ask = (page: string) => `[[mac-bridge screenshot token=${token} url=https://example.com/${page}]]`;
    cloud.events.push(
      say("e1", ask("answered")),
      { type: "user", uuid: "e2", message: { content: "Mac bridge: the screenshot of https://example.com/answered is attached to the card's thread." } } as CloudEvent,
      say("e3", ask("pending")),
    );
    await createCloudNodeClient(parts).readRun({ runId });
    expect(shots).toEqual(["https://example.com/pending"]);
    // A finished session is not written to: a message would start it again.
    cloud.events.push(say("e4", ask("late")), { type: "result", subtype: "success", uuid: "e5", result: "ok" } as CloudEvent);
    const sent = cloud.sent.length;
    await createCloudNodeClient(parts).readRun({ runId });
    expect(cloud.sent.length).toBe(sent);
  });

  test("a token of another card is refused: nothing is shot", async () => {
    const cfg = bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home: root });
    const shots: string[] = [];
    const bridge = createMacBridgeWiring({ stateDir: root, repoPathOfTask: () => null, cfg, shoot: async (u) => { shots.push(u); } })!;
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => null, git: fakeGit, bridge: bridge.cloud });
    const { runId } = await node.createRun({ body });
    await node.readRun({ runId });
    const foreign = issueCardToken(cfg, "another-card", Date.now());
    cloud.events.push(say("e1", `[[mac-bridge screenshot token=${foreign} url=https://example.com]]`));
    const r = await node.readRun({ runId });
    expect(shots).toEqual([]);
    expect(r.comments.some((c) => c.content.includes("401"))).toBe(true);
  });

  test("bridge off (the default): no section in the prompt, no wiring at all", () => {
    expect(createMacBridgeWiring({ stateDir: root, repoPathOfTask: () => null, env: {} })).toBeUndefined();
  });
});
