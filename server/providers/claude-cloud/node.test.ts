/**
 * @covers KANBAN-76
 * @covers KANBAN-77
 * @covers KANBAN-CLOUD-ROUND-01
 * @covers KANBAN-CLOUD-WAIT-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudApi, CloudSetupError, setCloudApiBase, type CloudEvent, type FetchLike } from "./api";
import type { CloudAccountRotation } from "./accounts";
import { cloudModelFor, companionSources, createCloudNodeClient, resolveGithubSlug, type GitRun } from "./node";
import { NODE_STALL_MS, NODE_STALL_OBSERVE_MS, observeRun } from "../../services/node-run-stall";
import { createNodeBranchPlanter } from "../../services/node-branch-plant";
import { CLAUDE_NEWEST } from "../../../shared/claude-model-id";
import { runGit } from "../../lib/run-git";
import { gitEnv } from "../../../tests/setup/bun-test-preload";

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
function fakeCloud({ distinctIds = false } = {}) {
  const events: CloudEvent[] = [];
  let created: {
    session_context: { sources: Array<{ url: string; revision: string }>; outcomes: Array<{ git_info: { branches: string[] } }>; model: string };
    events: Array<{ data: { message: { content: string } } }>;
  } | null = null;
  const creates: string[] = [];
  const posts: string[] = [];
  const bodies: Array<{ events?: Array<{ type?: string; request?: { subtype?: string; mode?: string }; response?: { response?: { behavior?: string } } }> }> = [];
  const f: FetchLike = async (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (path === "/v1/environment_providers") return json({ environments: [{ environment_id: "env_x", kind: "anthropic_cloud", state: "active" }] });
    if (path === "/v1/sessions" && init?.method === "POST") {
      created = JSON.parse(String(init.body));
      const id = distinctIds && creates.length > 0 ? `session_n${creates.length + 1}` : "session_n";
      creates.push(id);
      return json({ id });
    }
    if (init?.method === "POST") {
      const b = init.body ? JSON.parse(String(init.body)) : {};
      bodies.push(b);
      if (b.events?.[0]?.request?.subtype !== "set_permission_mode") posts.push(path);
    }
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
    bodies,
    branch: () => created!.session_context.outcomes[0].git_info.branches[0],
    model: () => created!.session_context.model,
    revision: () => created!.session_context.sources[0].revision,
    sources: () => created!.session_context.sources.map((s) => `${s.url}@${s.revision}`),
    prompt: () => created!.events[0].data.message.content,
    /** `pushAs`: the name the session really pushes, when its harness gives it another one. */
    work(name?: string) {
      const pushAs = name ?? this.branch();
      rmSync(cloudWork, { recursive: true, force: true });
      sh(["clone", "-q", origin, cloudWork]);
      sh(["switch", "-q", "-c", pushAs], cloudWork);
      writeFileSync(join(cloudWork, "b.txt"), "fatto nel cloud\n");
      sh(["add", "."], cloudWork);
      sh(["commit", "-q", "-m", "lavoro cloud"], cloudWork);
      sh(["push", "-q", "origin", pushAs], cloudWork);
      return sh(["rev-parse", "HEAD"], cloudWork);
    },
  };
}

const body = { originTaskId: "abcdef1234567890", text: "Aggiungi b.txt", description: "", model: "claude-code:sonnet", effort: "low" };

describe("nodo cloud", () => {
  test("a session that sends events but writes no comment is not stalled", async () => {
    const cloud = fakeCloud();
    let clock = Date.now();
    const launchedAt = clock;
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, now: () => clock });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    const first = observeRun(undefined, await node.readRun({ runId }), { now: clock, launchedAt });

    clock += NODE_STALL_MS + NODE_STALL_OBSERVE_MS;
    cloud.events.push({ type: "assistant", uuid: "a1" });
    const report = await node.readRun({ runId });

    expect(report.aliveAt).toBe(clock);
    expect(observeRun(first.watch, report, { now: clock, launchedAt }).stalled).toBe(false);
  });

  test("card → sessione → ramo su origin → bundle piantato nel checkout", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    expect(runId).toBe("session_n");
    expect(cloud.branch()).toMatch(/^claude\/card-abcdef12-/);
    expect(cloud.model()).toBe(CLAUDE_NEWEST.sonnet);

    // The first report stays empty: the lane uses it to lure comments.
    const r0 = await node.readRun({ runId });
    expect(r0.status).toBe("in_progress");
    expect(r0.comments).toEqual([]);

    const tip = cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "r1", result: "Aggiunto b.txt, verificato con cat." });
    const r1 = await node.readRun({ runId });
    expect(r1.status).toBe("review");
    expect(r1.deliveryBranch).toBe(cloud.branch());
    expect(r1.deliveryCommit).toBe(tip);
    expect(r1.comments[0]).toMatchObject({ id: "r1", author: "agent", kind: "delivery" });
    expect(r1.comments[0].content).toContain("https://claude.ai/code/session_n");

    const bundle = await node.fetchBundle({ runId });
    expect(bundle.empty).toBe(false);
    const planter = createNodeBranchPlanter({ repoPathOf: () => checkout });
    const planted = await planter.plantBranch({
      projectId: "p", branch: r1.deliveryBranch!, baseSha: r1.baseSha, bundle: bundle.empty ? null : bundle.bytes,
    });
    expect(planted).toMatchObject({ planted: true, commit: tip });
    expect(sh(["show", `${r1.deliveryBranch}:b.txt`], checkout)).toBe("fatto nel cloud");
  });

  test("a restart between the delivery report and the bundle download reports the same delivery again", async () => {
    const cloud = fakeCloud();
    const statePath = join(root, "state-delivered", "runs.json");
    const client = () => createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    const a = client();
    const { runId } = await a.createRun({ body: { ...body, originTaskId: "de11fe4ed000", originUrl: origin } });
    await a.readRun({ runId });
    const tip = cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "r1", result: "done" });
    expect((await a.readRun({ runId })).deliveryCommit).toBe(tip);

    // A new process: it has nothing but the state file.
    const b = client();
    await b.readRun({ runId });
    const again = await b.readRun({ runId });
    expect(again.status).toBe("review");
    expect(again.deliveryCommit).toBe(tip);
    expect((await b.fetchBundle({ runId })).empty).toBe(false);

    // Cancelled by the board (the card moved on): forgotten.
    await client().cancelRun({ runId });
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({});
  });

  test("preparing the bundle pulls no tag and runs neither the user's hooks nor git maintenance", async () => {
    const cloud = fakeCloud();
    // What the throwaway repo holds right after its fetch: it is deleted once the bundle is read.
    let fetchedRefs: string[] = [];
    const git: GitRun = async (args, cwd) => {
      // An explicit `env` is what carries the variables set below to the child: Bun does not by itself.
      const r = await runGit(cwd ?? process.cwd(), args, { timeoutMs: 60_000, env: { GIT_TERMINAL_PROMPT: "0" } });
      if (args.includes("fetch")) fetchedRefs = sh(["for-each-ref", "--format=%(refname)"], cwd).split("\n");
      return r;
    };
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, git });
    const { runId } = await node.createRun({ body: { ...body, originTaskId: "7a95c0de0000", originUrl: origin } });
    // The first report never looks at the session: the next one delivers.
    await node.readRun({ runId });
    const tags = Array.from({ length: 60 }, (_, i) => `refs/tags/bulk-${i}`);
    const updateTags = (lines: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"], { cwd: origin, stdin: Buffer.from(lines.join("")), env: gitEnv() });
      if (r.exitCode !== 0) throw new Error(`update-ref: ${r.stderr}`);
    };
    const hooks = join(root, "user-hooks");
    const calls = join(root, "hook-calls.log");
    const trace = join(root, "git-trace.log");
    const config = join(root, "user.gitconfig");
    const { GIT_CONFIG_GLOBAL, GIT_CONFIG_COUNT, GIT_TRACE2_EVENT } = process.env;
    const saved = { GIT_CONFIG_GLOBAL, GIT_CONFIG_COUNT, GIT_TRACE2_EVENT };
    const forwardSlashes = (path: string) => path.replaceAll("\\", "/");
    try {
      updateTags(tags.map((t) => `create ${t} ${sh(["rev-parse", "main"], origin)}\n`));
      const tip = cloud.work();
      cloud.events.push({ type: "result", subtype: "success", uuid: "r1", result: "done" });
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, "reference-transaction"), `#!/bin/sh\necho "$1" >> "${forwardSlashes(calls)}"\n`, { mode: 0o755 });
      writeFileSync(config, `[core]\n\thooksPath = ${forwardSlashes(hooks)}\n`);
      process.env.GIT_CONFIG_GLOBAL = config;
      // The test preload forces its own `core.hooksPath` through these, over any config file.
      process.env.GIT_CONFIG_COUNT = "0";
      process.env.GIT_TRACE2_EVENT = trace;

      const report = await node.readRun({ runId });
      const bundle = await node.fetchBundle({ runId });

      expect(report.deliveryCommit).toBe(tip);
      expect(report.baseSha).toBe(sh(["rev-parse", "HEAD"], checkout));
      expect({
        hookCalls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0,
        refsFetched: fetchedRefs.length,
        maintenanceRan: readFileSync(trace, "utf8").includes('"maintenance"'),
      }).toEqual({ hookCalls: 0, refsFetched: 1, maintenanceRan: false });
      if (bundle.empty) throw new Error("empty bundle");
      const file = join(root, "delivered.bundle");
      writeFileSync(file, bundle.bytes);
      sh(["bundle", "verify", file], checkout);
      expect(sh(["bundle", "list-heads", file], checkout)).toBe(`${tip} refs/heads/${report.deliveryBranch}`);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      updateTags(tags.map((t) => `delete ${t}\n`));
    }
    // Without the fix every tag spawns the hook: slow enough on a busy machine to hide the assertion.
  }, 120_000);

  // card 8676a06f, 28-29/12: a session that had to wait was moved to review, twice.
  test("a finished session with a pushed branch and a declared wait goes back to waiting, branch kept", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originTaskId: "8676a06f0000", originUrl: origin } });
    expect(cloud.prompt()).toContain("TOPICS-WAIT <minuti>: <motivo>");
    await node.readRun({ runId });
    cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "w1", result: "Preparato il pezzo mio.\n\n`TOPICS-WAIT 40: the other delivery is not on main yet`\n" });
    const r = await node.readRun({ runId });
    expect(r).toMatchObject({
      status: "todo", dispatchState: "waiting", dispatchError: null,
      reason: "the other delivery is not on main yet", waitMinutes: 40, deliveryBranch: cloud.branch(),
    });
    expect(r.comments[0].content).toContain("Preparato il pezzo mio.");
    expect(r.comments[0].content).not.toContain("TOPICS-WAIT");
    expect(r.comments[0].kind).not.toBe("delivery");
  });

  test("a declared wait with nothing pushed waits too", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originTaskId: "8676a06f1111", originUrl: origin } });
    await node.readRun({ runId });
    cloud.events.push({ type: "result", subtype: "success", uuid: "w2", result: "TOPICS-WAIT 15: nothing to start from yet" });
    const r = await node.readRun({ runId });
    expect(r).toMatchObject({ status: "todo", dispatchState: "waiting", waitMinutes: 15, deliveryBranch: null });
  });

  test("the marker quoted before the summary is not a declared wait: the branch is delivered", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originTaskId: "8676a06f2222", originUrl: origin } });
    await node.readRun({ runId });
    cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "w3", result: "The form is:\nTOPICS-WAIT 40: reason\nDone and verified." });
    const r = await node.readRun({ runId });
    expect(r).toMatchObject({ status: "review", dispatchState: "delivered", deliveryBranch: cloud.branch() });
  });

  test("il prompt vieta i trailer Co-Authored-By nei commit", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originTaskId: "0bda227eaaaa", originUrl: origin } });
    expect(cloud.prompt()).toContain("non aggiungere mai righe `Co-Authored-By`");
  });

  // card 3f8a6da3: the cloud signed as itself and the land refused every delivery.
  test("il prompt porta l'identità git passata dall'origine, e senza identità non ne inventa una", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originTaskId: "1bda227eaaaa", originUrl: origin, gitIdentity: { name: "Repo Owner", email: "owner@example.test" } } });
    expect(cloud.prompt()).toContain('git config user.name "Repo Owner"');
    expect(cloud.prompt()).toContain('git config user.email "owner@example.test"');
    expect(cloud.prompt()).toContain("GIT_AUTHOR_EMAIL");
    const bare = fakeCloud();
    const node2 = createCloudNodeClient({ api: bare.api, repoPathOfTask: () => checkout });
    await node2.createRun({ body: { ...body, originTaskId: "2bda227eaaaa", originUrl: origin } });
    expect(bare.prompt()).not.toContain("git config user.name");
  });

  // card df5fd8c5, 30/10: moved to the cloud with a branch of its own, the session started from main
  // and the delivery lacked that branch's three commits (5 files in conflict at the land).
  test("una card con un ramo suo: la sessione parte da quel ramo, non dal default", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originTaskId: "df5fd8c5aaaa", originUrl: origin, baseBranch: "topics/endless-calf" } });
    expect(cloud.revision()).toBe("topics/endless-calf");
    expect(cloud.prompt()).toContain("creato da `topics/endless-calf`");
  });

  test("senza ramo suo la sessione parte dal ramo di default di origin", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originTaskId: "0123456789ab", originUrl: origin } });
    expect(cloud.revision()).toBe("main");
  });

  // 06/12: the Jarvis migration cards edit the jarvis repo too; the VM clones only the listed sources.
  test("una card che cita un repo compagno lo riceve come seconda source", async () => {
    process.env.TOPICS_CLOUD_COMPANION_REPOS = "acme/jarvis";
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originTaskId: "5bf179eaaaaa", originUrl: origin, description: "Spegni gli script in ~/.claude/jarvis/scripts" } });
    expect(cloud.sources()).toEqual([`https://github.com/${origin}@main`, "https://github.com/acme/jarvis@main"]);
    expect(cloud.branch()).toStartWith("claude/card-5bf179ea-");
    delete process.env.TOPICS_CLOUD_COMPANION_REPOS;
  });

  test("una card che non cita jarvis resta su una sola source", async () => {
    process.env.TOPICS_CLOUD_COMPANION_REPOS = "acme/jarvis";
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originTaskId: "1111aaaa2222", originUrl: origin, text: "Jarvis dice ciao" } });
    expect(cloud.sources()).toHaveLength(1);
    delete process.env.TOPICS_CLOUD_COMPANION_REPOS;
  });

  // card ff0bb951, 26/10: the cloud harness forces its own suffix on the branch of the session
  // (`...-6864` became `...-6864-jkf907`); the node looked for the bare name and reported the branch as missing.
  test("il cloud aggiunge un suffisso al ramo: si trova per prefisso, anche senza eventi", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    const pushed = `${cloud.branch()}-jkf907`;
    const tip = cloud.work(pushed);
    cloud.events.push({ type: "result", subtype: "success", uuid: "r3", result: "fatto" });
    const r = await node.readRun({ runId });
    expect(r.status).toBe("review");
    expect(r.dispatchError).toBeNull();
    expect(r.deliveryBranch).toBe(pushed);
    expect(r.deliveryCommit).toBe(tip);
    const bundle = await node.fetchBundle({ runId });
    expect(bundle.empty).toBe(false);
  });

  test("il ramo spinto ha un altro nome: lo dichiara l'evento push della sessione", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    const tip = cloud.work("claude/un-altro-nome-x1y2");
    // Shape measured on the real session of ff0bb951: `vcs_state_changed` with kind «push».
    cloud.events.push({ type: "system", subtype: "vcs_state_changed", uuid: "v1", kind: "push", branch: "claude/un-altro-nome-x1y2" });
    cloud.events.push({ type: "result", subtype: "success", uuid: "r4", result: "fatto" });
    const r = await node.readRun({ runId });
    expect(r.deliveryBranch).toBe("claude/un-altro-nome-x1y2");
    expect(r.deliveryCommit).toBe(tip);
  });

  // Found by the second-model check of this change: the prefix answer came, and a second call for the
  // tip of the branch hit a mute origin, which read as «branch not pushed».
  test("origin cade subito dopo la ricerca per prefisso: il ramo si consegna lo stesso", async () => {
    const cloud = fakeCloud();
    let globAnswered = false;
    const git: GitRun = async (args, cwd) => {
      if (args[0] === "ls-remote" && globAnswered) return { code: 128, stdout: "", stderr: "unable to access" };
      const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env });
      if (args[0] === "ls-remote" && args.some((a) => a.endsWith("-*"))) globAnswered = true;
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, git });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    const pushed = `${cloud.branch()}-jkf907`;
    cloud.work(pushed);
    cloud.events.push({ type: "result", subtype: "success", uuid: "r6", result: "fatto" });
    const r = await node.readRun({ runId });
    expect(globAnswered).toBe(true);
    expect(r.dispatchError).toBeNull();
    expect(r.deliveryBranch).toBe(pushed);
  });

  // Second-model check, round 2: a stale branch with the asked-for name must not outrank the push
  // the session declares, and two branches under one prefix must not be settled by alphabetical luck.
  test("il ramo che la sessione dichiara spinto batte quello col nome atteso", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.work();
    const real = `${cloud.branch()}-zzz-current`;
    const tip = cloud.work(real);
    cloud.events.push({ type: "system", subtype: "vcs_state_changed", uuid: "v2", kind: "push", branch: real });
    cloud.events.push({ type: "result", subtype: "success", uuid: "r7", result: "fatto" });
    const r = await node.readRun({ runId });
    expect(r.deliveryBranch).toBe(real);
    expect(r.deliveryCommit).toBe(tip);
  });

  test("più rami sotto il prefisso e nessun evento: non ne sceglie uno, li nomina", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.work(`${cloud.branch()}-aaa-foreign`);
    cloud.work(`${cloud.branch()}-zzz-current`);
    cloud.events.push({ type: "result", subtype: "success", uuid: "r8", result: "fatto" });
    const r = await node.readRun({ runId });
    expect(r.deliveryBranch).toBeNull();
    expect(r.dispatchError).toBe("cloud_no_branch");
    expect(r.reason).toContain("aaa-foreign");
    expect(r.reason).toContain("zzz-current");
  });

  test("a turn that ends while background agents work is not the delivery; the one after them is", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    const agents = (n: number) => ({ type: "system", subtype: "background_tasks_changed", uuid: `bg${n}`, tasks: [
      ...Array.from({ length: n }, (_, i) => ({ task_id: `a${i}`, task_type: "local_agent" })),
    ] });
    cloud.events.push(agents(2), { type: "result", subtype: "success", uuid: "half", result: "waiting for the agents" });
    expect((await node.readRun({ runId })).dispatchState).toBe("working");
    cloud.events.push(agents(0));
    expect((await node.readRun({ runId })).dispatchState).toBe("working");
    cloud.events.push({ type: "result", subtype: "success", uuid: "whole", result: "all of it" });
    const r = await node.readRun({ runId });
    expect(r.status).toBe("review");
    expect(r.comments.some((c) => c.content.includes("all of it"))).toBe(true);
  });

  // Seen in a real session: the turn ended while a build was still running, three times out of four.
  test("a turn that ends while a background command runs waits for it, up to 45 minutes of silence", async () => {
    let t = 0;
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, now: () => t });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    const open = { type: "system", subtype: "background_tasks_changed", uuid: "bg", tasks: [{ task_id: "build", task_type: "local_bash" }] };
    cloud.events.push(open, { type: "result", subtype: "success", uuid: "half", result: "the build is running" });
    expect((await node.readRun({ runId })).dispatchState).toBe("working");
    t = 44 * 60_000;
    expect((await node.readRun({ runId })).dispatchState).toBe("working");
    t = 46 * 60_000;
    const r = await node.readRun({ runId });
    expect(r.status).toBe("review");
    expect(r.dispatchError).not.toBe("cloud_session_stalled");
    expect(r.comments.some((c) => c.content.includes("the build is running"))).toBe(true);
  });

  test("la sessione non ha spinto niente: review senza ramo, col nome che si cercava", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.events.push({ type: "result", subtype: "success", uuid: "r5", result: "non riesco a riprodurlo" });
    const r = await node.readRun({ runId });
    expect(r.deliveryBranch).toBeNull();
    expect(r.dispatchError).toBe("cloud_no_branch");
    expect(r.reason).toContain(cloud.branch());
  });

  const refusedPush = async (events: Array<Record<string, unknown>>, summary: string) => {
    const cloud = fakeCloud();
    const git: GitRun = async () => ({ code: 0, stdout: "", stderr: "" });
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, git });
    const { runId } = await node.createRun({ body: { ...body, originUrl: "https://github.com/o/closed" } });
    await node.readRun({ runId });
    for (const ev of events) cloud.events.push(ev as never);
    cloud.events.push({ type: "result", subtype: "success", uuid: "r403", result: summary });
    return { node, report: await node.readRun({ runId }) };
  };

  test("a push GitHub refuses with 403 is remembered against the account", async () => {
    const { node, report } = await refusedPush([
      { type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git push -u origin HEAD 2>&1 | tail -5" } }] } },
      { type: "user", uuid: "u1", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "fatal: unable to access 'https://github.com/o/closed/': The requested URL returned error: 403" }] } },
    ], "done, the work is only here");
    expect(report.deliveryBranch).toBeNull();
    expect(report.dispatchError).toBe("cloud_push_denied");
    expect(node.repoRefusal("o/closed")).not.toBeNull();
  });

  test("a summary that only cites a 403 does not take the account off the repository", async () => {
    const { node, report } = await refusedPush([
      { type: "assistant", uuid: "a2", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun test" } }] } },
      { type: "user", uuid: "u2", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "remote: Permission to o/closed denied (a fixture)" }] } },
    ], "the route now answers 403 to a guest; I did not push");
    expect(report.dispatchError).toBe("cloud_no_branch");
    expect(node.repoRefusal("o/closed")).toBeNull();
  });

  test("sessione in errore anche dopo aver spinto: review senza ramo, col motivo", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.work();
    cloud.events.push({ type: "result", subtype: "error_during_execution", uuid: "r9" });
    const r = await node.readRun({ runId });
    expect(r.status).toBe("review");
    expect(r.deliveryBranch).toBeNull();
    expect(r.dispatchState).toBe("needs_input");
    expect(r.dispatchError).toBe("cloud_session_failed");
    expect(r.reason).toContain("errore");
  });

  test("checkout indietro rispetto a origin: il ramo si pianta lo stesso", async () => {
    // Someone pushes to main after our last fetch: the checkout does not have that commit.
    const other = join(root, "other");
    sh(["clone", "-q", origin, other]);
    writeFileSync(join(other, "c.txt"), "altrove\n");
    sh(["add", "."], other);
    sh(["commit", "-q", "-m", "avanti"], other);
    sh(["push", "-q", "origin", "main"], other);
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    const tip = cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "r2", result: "ok" });
    const r = await node.readRun({ runId });
    expect(r.deliveryBranch).toBe(cloud.branch());
    const bundle = await node.fetchBundle({ runId });
    const planted = await createNodeBranchPlanter({ repoPathOf: () => checkout }).plantBranch({
      projectId: "p", branch: r.deliveryBranch!, baseSha: r.baseSha, bundle: bundle.empty ? null : bundle.bytes,
    });
    expect(planted).toMatchObject({ planted: true, commit: tip });
    expect(sh(["show", `${r.deliveryBranch}:c.txt`], checkout)).toBe("altrove");
  });

  test("dopo un riavvio la stessa card riprende la sessione viva, non ne apre un'altra", async () => {
    const statePath = join(root, "state", "runs.json");
    const cloud = fakeCloud();
    const a = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    const first = await a.createRun({ body: { ...body, originUrl: origin } });
    // The process restarts: new client, same state folder.
    const b = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    const again = await b.createRun({ body: { ...body, originUrl: origin } });
    expect(again.runId).toBe(first.runId);
    expect(cloud.creates).toEqual(["session_n"]);
    // Truly cancelled: the session receives the interrupt and the archive, and is never resumed.
    await b.cancelRun({ runId: again.runId });
    expect(cloud.posts).toEqual(["/v1/sessions/session_n/events", "/v1/sessions/session_n/archive"]);
    await b.createRun({ body: { ...body, originUrl: origin } });
    expect(cloud.creates).toEqual(["session_n", "session_n"]);
  });

  // 27/12, card 5d46ee3e: the card went to the PC, was delivered there and sent back, and on its return the
  // cloud handed over the session started before all that. The send-back text never reached an agent.
  for (const login of ["single login", "rotation"] as const) {
    test(`a restart, a delivery from another node and a send-back start a new session (${login})`, async () => {
      const statePath = join(root, `state-sent-back-${login.replace(" ", "-")}`, "runs.json");
      const cloud = fakeCloud({ distinctIds: true });
      let clock = Date.parse("2026-12-26T22:04:00Z");
      const rotation: CloudAccountRotation | undefined = login === "rotation"
        ? { refresh: async () => {}, order: () => ["a"], rows: () => [], block: () => {} }
        : undefined;
      const client = () => createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath, now: () => clock, rotation });
      const first = await client().createRun({ body: { ...body, originUrl: origin } });
      // Restart; the PC delivers and the card is sent back before it comes to the cloud again.
      clock = Date.parse("2026-12-27T02:54:29Z");
      const second = await client().createRun({
        body: { ...body, originUrl: origin, description: "SEND-BACK: add the missing test", roundAt: "2026-12-27T02:50:00Z" },
      });

      expect(second.runId).not.toBe(first.runId);
      expect(cloud.posts).toContain(`/v1/sessions/${first.runId}/archive`);
      expect(cloud.prompt()).toContain("SEND-BACK: add the missing test");
      expect(Object.keys(JSON.parse(readFileSync(statePath, "utf8")))).toEqual([second.runId]);
    });

    test(`a restart after the send-back that started the session resumes it (${login})`, async () => {
      const statePath = join(root, `state-same-round-${login.replace(" ", "-")}`, "runs.json");
      const cloud = fakeCloud({ distinctIds: true });
      const rotation: CloudAccountRotation | undefined = login === "rotation"
        ? { refresh: async () => {}, order: () => ["a"], rows: () => [], block: () => {} }
        : undefined;
      const now = () => Date.parse("2026-12-27T03:00:00Z");
      const client = () => createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath, now, rotation });
      const launch = { body: { ...body, originUrl: origin, roundAt: "2026-12-27T02:50:00Z" } };
      const first = await client().createRun(launch);
      expect((await client().createRun(launch)).runId).toBe(first.runId);
      expect(cloud.creates).toEqual(["session_n"]);
      expect(cloud.posts).toEqual([]);
    });
  }

  // The lane that goes back to reading a run never calls `createRun`: 24/12, 18 sessions stayed «working» for ever.
  test("dopo un riavvio chi legge soltanto raccoglie la consegna finita nel frattempo", async () => {
    const statePath = join(root, "state-read", "runs.json");
    const cloud = fakeCloud();
    const a = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    const { runId } = await a.createRun({ body: { ...body, originUrl: origin } });
    cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "r-restart", result: "fatto" });
    const b = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    expect((await b.readRun({ runId })).status).toBe("in_progress");
    const r = await b.readRun({ runId });
    expect(r).toMatchObject({ status: "review", dispatchState: "delivered", deliveryBranch: cloud.branch() });
    expect(r.comments.some((c) => c.content.includes("fatto"))).toBe(true);
    expect(cloud.creates).toEqual(["session_n"]);
  });

  test("dopo un riavvio una sessione ancora viva conta fra quelle vive", async () => {
    const statePath = join(root, "state-live", "runs.json");
    const cloud = fakeCloud();
    const a = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    const { runId } = await a.createRun({ body: { ...body, originUrl: origin } });
    const b = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    expect(b.liveCount()).toBe(0);
    await b.readRun({ runId });
    expect(b.liveCount()).toBe(1);
  });

  // Bar mutation: the session stops sending events. The card is stalled, never delivered.
  test("sessione muta oltre la soglia: review come ferma, senza ramo", async () => {
    const cloud = fakeCloud();
    let t = 1_000;
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, stallMs: 60_000, now: () => t });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    t += 30_000;
    expect((await node.readRun({ runId })).status).toBe("in_progress");
    t += 31_000;
    const r = await node.readRun({ runId });
    expect(r.status).toBe("review");
    expect(r.dispatchState).toBe("needs_input");
    expect(r.dispatchError).toBe("cloud_session_stalled");
    expect(r.deliveryBranch).toBeNull();
  });

  test("un permesso chiesto riceve la risposta della politica, una volta sola", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.events.push({ type: "control_request", uuid: "c1", request_id: "req_1", request: { tool_name: "Bash" } });
    await node.readRun({ runId });
    const answers = () => cloud.bodies.filter((b) => b.events?.[0]?.type === "control_response").length;
    expect(answers()).toBe(1);
    await node.readRun({ runId });
    expect(answers()).toBe(1);
  });

  test("con l'API vera, un origin non GitHub va in review col motivo, senza sessione", async () => {
    setCloudApiBase(null);
    try {
      const cloud = fakeCloud();
      const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
      const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
      expect(cloud.creates).toEqual([]);
      expect((await node.readRun({ runId })).status).toBe("in_progress");
      const r = await node.readRun({ runId });
      expect(r).toMatchObject({ status: "review", dispatchError: "cloud_refused", deliveryBranch: null });
      expect(r.reason).toContain("solo da GitHub");
    } finally { setCloudApiBase("http://fake.test"); }
  });

  test("account senza ambiente cloud attivo: createRun rifiuta con cloud_account, nessuna sessione, e il nodo non risulta pronto", async () => {
    const creates: string[] = [];
    const api = new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), async (url, init) => {
      if (url.endsWith("/v1/environment_providers")) {
        return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state: "inactive" }] }));
      }
      if (init?.method === "POST") creates.push(url);
      return new Response(JSON.stringify({ id: "session_x" }));
    });
    const node = createCloudNodeClient({ api, repoPathOfTask: () => checkout });
    expect(node.environmentReady()).toBeNull();
    const err = await node.createRun({ body: { ...body, originTaskId: "senzaambiente1", originUrl: origin } }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CloudSetupError);
    expect((err as CloudSetupError).reason).toBe("cloud_account");
    expect((err as Error).message).toContain("nessun ambiente cloud attivo");
    expect(creates).toEqual([]);
    expect(node.environmentReady()).toEqual({ ok: false, reason: "nessun ambiente cloud attivo sull'account" });
  });

  test("probeEnvironment: risposta certa aggiorna lo stato, un errore di rete lo lascia com'era, al massimo una domanda per intervallo", async () => {
    let mode: "none" | "active" | "down" = "none";
    let asked = 0;
    let t = 0;
    const api = new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), async () => {
      asked++;
      if (mode === "down") throw new Error("fetch failed");
      const state = mode === "active" ? "active" : "inactive";
      return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state }] }));
    });
    const node = createCloudNodeClient({ api, repoPathOfTask: () => checkout, now: () => t });
    await node.probeEnvironment(1_000);
    expect(node.environmentReady()?.ok).toBe(false);
    mode = "active";
    await node.probeEnvironment(1_000);
    expect(asked).toBe(1);
    t += 1_000;
    await node.probeEnvironment(1_000);
    expect(node.environmentReady()).toEqual({ ok: true, reason: "" });
    mode = "down";
    t += 1_000;
    await node.probeEnvironment(1_000);
    expect(asked).toBe(3);
    expect(node.environmentReady()?.ok).toBe(true);
  });

  test("un token rifiutato (401/403) è l'account, non un servizio muto", async () => {
    const api = new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), async () => new Response("no", { status: 403 }));
    const err = await api.defaultEnvironmentId().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CloudSetupError);
    const five = new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), async () => new Response("boom", { status: 503 }));
    const e5 = await five.defaultEnvironmentId().then(() => null, (e: unknown) => e);
    expect(e5).not.toBeInstanceOf(CloudSetupError);
  });

  test("su un'API finta il token vero non si chiede nemmeno", async () => {
    let asked = 0;
    const seen: string[] = [];
    const api = new CloudApi(async () => { asked++; return { accessToken: "VERO", orgUuid: "o" }; }, async (url, init) => {
      seen.push(`${url} ${(init?.headers as Record<string, string>).Authorization}`);
      return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state: "active" }] }));
    });
    await api.defaultEnvironmentId();
    expect(asked).toBe(0);
    expect(seen).toEqual(["http://fake.test/v1/environment_providers Bearer e2e-fake"]);
  });

  test("origin muto alla fine: si riprova, non diventa «ramo non spinto»", async () => {
    const cloud = fakeCloud();
    let originDown = false;
    const git: GitRun = async (args, cwd) => {
      if (originDown && args[0] === "ls-remote" && !args.includes("--symref")) return { code: 128, stdout: "", stderr: "unable to access" };
      const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env });
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, git });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.work();
    cloud.events.push({ type: "result", subtype: "success", uuid: "r5", result: "ok" });
    originDown = true;
    expect((await node.readRun({ runId })).status).toBe("in_progress");
    originDown = false;
    const r = await node.readRun({ runId });
    expect(r.status).toBe("review");
    expect(r.deliveryBranch).toBe(cloud.branch());
  });

  test("interrupt e fine sessione nel flusso non sono domande", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    // Shapes copied from a real session of 26/10.
    cloud.events.push({ type: "control_request", uuid: "x1", request_id: "r-int", request: { subtype: "interrupt", cancel_queued: true } });
    cloud.events.push({ type: "control_request", uuid: "x2", request_id: "r-end", request: { subtype: "end_session", reason: "archived" } });
    cloud.events.push({ type: "control_request", uuid: "x3", request_id: "r-ask", request: { subtype: "can_use_tool", tool_name: "Bash" } });
    // An ordinary tool is answered by the policy: allowed, and nothing reaches the thread.
    expect((await node.readRun({ runId })).comments).toEqual([]);
    expect(cloud.bodies.at(-1)?.events?.[0]?.response?.response?.behavior).toBe("allow");
  });

  test("la sessione nasce senza richieste di permesso", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    await node.createRun({ body: { ...body, originUrl: origin } });
    const req = cloud.bodies.map((b) => b.events?.[0]?.request).find((r) => r?.subtype === "set_permission_mode");
    expect(req?.mode).toBe("bypassPermissions");
  });

  test("una domanda che serve a una persona va nel thread, non sull'app Claude", async () => {
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.events.push({ type: "control_request", uuid: "x4", request_id: "r-q", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion" } });
    expect((await node.readRun({ runId })).comments.map((c) => c.id)).toEqual(["ask-r-q"]);
    expect(cloud.bodies.at(-1)?.events?.[0]?.response?.response?.behavior).toBe("deny");
  });

  test("una domanda ritirata dalla sessione non tiene la card appesa", async () => {
    const cloud = fakeCloud();
    let t = 1_000;
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, stallMs: 60_000, now: () => t });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.events.push({ type: "control_request", uuid: "q1", request_id: "req_q", request: { subtype: "can_use_tool", tool_name: "Bash" } });
    cloud.events.push({ type: "control_cancel_request", uuid: "q2", request_id: "req_q" });
    expect((await node.readRun({ runId })).comments).toEqual([]);
    t += 61_000;
    expect((await node.readRun({ runId })).dispatchError).toBe("cloud_session_stalled");
  });

  test("rimandare indietro una card consegnata non archivia la sessione finita", async () => {
    const statePath = join(root, "state2", "runs.json");
    const cloud = fakeCloud();
    const node = createCloudNodeClient({ api: cloud.api, repoPathOfTask: () => checkout, statePath });
    const { runId } = await node.createRun({ body: { ...body, originUrl: origin } });
    await node.readRun({ runId });
    cloud.events.push({ type: "result", subtype: "error_during_execution", uuid: "r7" });
    expect((await node.readRun({ runId })).status).toBe("review");
    await node.cancelRun({ runId });
    expect(cloud.posts).toEqual([]);
  });

  test("nomi", async () => {
    expect(await resolveGithubSlug("git@github.com:armonia/topics-app.git")).toBe("armonia/topics-app");
    expect(await resolveGithubSlug("https://github.com/armonia/topics-app")).toBe("armonia/topics-app");
    expect(await resolveGithubSlug("/tmp/x.git")).toBeNull();
    expect(await resolveGithubSlug("ssh://git@ssh.github.com:443/o/r.git")).toBe("o/r");
    expect(await resolveGithubSlug("https://notgithub.com/o/r.git")).toBeNull();
    expect(await resolveGithubSlug("https://github.com.evil.example/o/r.git")).toBeNull();
    expect(await resolveGithubSlug("/srv/mirrors/github.com/o/r.git")).toBeNull();
    expect(await resolveGithubSlug("https://github.com-lavoro/o/r")).toBeNull();
    // An alias is GitHub only if ssh resolves it there: without config, these are real domains.
    expect(await resolveGithubSlug("git@github.com-evil.com:o/r.git")).toBeNull();
    expect(await resolveGithubSlug("ssh://git@github.com-attacker.example/o/r.git")).toBeNull();
    expect(await resolveGithubSlug("GIT@GITHUB.COM:O/R.GIT")).toBe("O/R");
    expect(await resolveGithubSlug("github.com:o/r.git")).toBe("o/r");
    expect(await resolveGithubSlug("git+ssh://git@github.com/o/r.git")).toBe("o/r");
    expect(cloudModelFor("claude-code:opus")).toBe(CLAUDE_NEWEST.opus);
    expect(cloudModelFor("codex:gpt-6")).toBe(CLAUDE_NEWEST.opus);
    expect(cloudModelFor(null)).toBe(CLAUDE_NEWEST.opus);
    expect(companionSources("vedi https://github.com/acme/jarvis/pull/3", "armonia/topics-app", "acme/jarvis")).toEqual([{ repo: "acme/jarvis", revision: "main" }]);
    expect(companionSources("acme/jarvis-private e ~/.claude/jarvis.bak", null, "acme/jarvis")).toEqual([]);
    expect(companionSources("acme/jarvis", "acme/jarvis", "acme/jarvis")).toEqual([]);
    expect(companionSources("acme/jarvis", null, "")).toEqual([]);
  });
});
