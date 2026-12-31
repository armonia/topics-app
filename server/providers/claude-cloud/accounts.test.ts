/**
 * The cloud launches on every vdm account in priority order: the best one with quota, linked to
 * GitHub and not just refused; a refusal moves to the next.
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudSeats } from "../../usage/cloud-pace";
import { CloudApi, setCloudApiBase, type FetchLike } from "./api";
import { createCloudAccountRotation, listSwitcherCloudAccounts, type AccountQuota } from "../../../scripts/lib/auth/accounts";
import { createCloudNodeClient } from "./node";

// The real base (null) makes CloudApi ask the credentials for the pinned account; the fetch is fake.
beforeAll(() => setCloudApiBase(null));
afterAll(() => setCloudApiBase(null));

const body = () => ({ originTaskId: `${crypto.randomUUID().replace(/-/g, "")}`, text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/o/r", baseBranch: "main" });

describe("cloud account rotation: unknown quota", () => {
  const accounts = [{ name: "unknown", label: null, priority: 2 }, { name: "known", label: null, priority: 1 }];

  test("an account with no quota answer yet is tried after one with a known quota under the threshold", () => {
    const rotation = createCloudAccountRotation({ accounts: () => accounts, quotaOf: (a) => (a === "known" ? { fiveHour: 10, sevenDay: 40 } : null) });
    expect(rotation.order()).toEqual(["known", "unknown"]);
  });

  test("the sampler's reading stands in while the reader has not answered, and a spent one is skipped", () => {
    const rotation = createCloudAccountRotation({ accounts: () => accounts, quotaOf: () => null, readingOf: (a) => (a.name === "unknown" ? { fiveHour: null, sevenDay: 100 } : { fiveHour: null, sevenDay: 20 }) });
    expect(rotation.order()).toEqual(["known"]);
  });
});

describe("cloud account rotation", () => {
  test("three accounts: the first exhausted, sessions go to the second, and to the third once the second refuses", async () => {
    const accounts = [{ name: "high", label: null, priority: 3 }, { name: "mid", label: null, priority: 2 }, { name: "low", label: null, priority: 1 }];
    const quota: Record<string, AccountQuota> = { high: { fiveHour: 20, sevenDay: 99 } };
    const rotation = createCloudAccountRotation({ accounts: () => accounts, quotaOf: (a) => quota[a] ?? null });
    let midRefuses = false;
    const launched: string[] = [];
    const f: FetchLike = async (url, init) => {
      const who = String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
      if (url.endsWith("/v1/environment_providers")) return new Response(JSON.stringify({ environments: [{ environment_id: `e-${who}`, kind: "anthropic_cloud", state: "active" }] }));
      if (url.endsWith("/v1/sessions") && init?.method === "POST") {
        if (who === "mid" && midRefuses) return new Response("usage limit reached", { status: 429 });
        launched.push(who);
        return new Response(JSON.stringify({ id: `s-${launched.length}` }));
      }
      return new Response("?", { status: 404 });
    };
    const api = new CloudApi(async (pin) => ({ accessToken: pin ?? "none", orgUuid: "o", accountId: pin ?? "none" }), f);
    const node = createCloudNodeClient({ api, repoPathOfTask: () => null, rotation, git: async () => ({ exitCode: 0, stdout: "", stderr: "" }) as never });

    for (let i = 0; i < 3; i++) await node.createRun({ body: body() });
    expect(launched).toEqual(["mid", "mid", "mid"]);
    midRefuses = true;
    await node.createRun({ body: body() });
    await node.createRun({ body: body() });
    expect(launched.slice(3)).toEqual(["low", "low"]);
    expect(node.liveCountOf("mid")).toBe(3);
    const rows = rotation.rows((a) => node.liveCountOf(a));
    expect(rows.map((r) => [r.account, r.state])).toEqual([["high", "quota"], ["mid", "quota"], ["low", "ok"]]);
  });

  test("an account that cannot reach the card's repository (400 repository access) is skipped for that card, not blocked", async () => {
    const rotation = createCloudAccountRotation({ accounts: () => [{ name: "a", label: null, priority: 2 }, { name: "b", label: null, priority: 1 }] });
    const f: FetchLike = async (url, init) => {
      const who = String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
      if (url.endsWith("/v1/environment_providers")) return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state: "active" }] }));
      if (who === "a") return new Response("GitHub repository access check failed for o/r", { status: 400 });
      return new Response(JSON.stringify({ id: "s-b" }));
    };
    const api = new CloudApi(async (pin) => ({ accessToken: pin ?? "none", orgUuid: "o", accountId: pin ?? "none" }), f);
    const node = createCloudNodeClient({ api, repoPathOfTask: () => null, rotation, git: async () => ({ exitCode: 0, stdout: "", stderr: "" }) as never });
    const run = await node.createRun({ body: body() });
    expect(run.runId).toBe("s-b");
    // The 400 is about this repository: account a keeps its seats for the others.
    expect(rotation.order()).toEqual(["a", "b"]);
  });

  test("the default login answers 401, another account has an environment: the node is ready (07/12)", async () => {
    const rotation = createCloudAccountRotation({ accounts: () => [{ name: "a", label: null, priority: 2 }, { name: "b", label: null, priority: 1 }] });
    const f: FetchLike = async (url, init) => {
      const who = String((init?.headers as Record<string, string>).Authorization).replace("Bearer ", "");
      if (who !== "b") return new Response("unauthorized", { status: 401 });
      if (url.endsWith("/v1/environment_providers")) return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state: "active" }] }));
      return new Response("?", { status: 404 });
    };
    const api = new CloudApi(async (pin) => ({ accessToken: pin ?? "keychain", orgUuid: "o", accountId: pin ?? "keychain" }), f);
    const node = createCloudNodeClient({ api, repoPathOfTask: () => null, rotation, git: async () => ({ exitCode: 0, stdout: "", stderr: "" }) as never });
    await node.probeEnvironment(0);
    expect(node.environmentReady()?.ok).toBe(true);
    expect(rotation.order()).toEqual(["b"]);
  });

  test("vdm accounts: only those with session scopes, higher priority first", () => {
    const dir = mkdtempSync(join(tmpdir(), "vdm-"));
    const scopes = ["user:profile", "user:sessions:claude_code"];
    writeFileSync(join(dir, "auto-2.json"), JSON.stringify({ claudeAiOauth: { scopes } }));
    writeFileSync(join(dir, "auto-2.priority"), "1");
    writeFileSync(join(dir, "auto-3.json"), JSON.stringify({ claudeAiOauth: { scopes } }));
    writeFileSync(join(dir, "auto-3.priority"), "2");
    writeFileSync(join(dir, "auto-4.json"), JSON.stringify({ claudeAiOauth: { scopes } }));
    writeFileSync(join(dir, "auto-9.json"), JSON.stringify({ claudeAiOauth: { scopes: ["user:inference"] } }));
    expect(listSwitcherCloudAccounts(dir).map((a) => a.name)).toEqual(["auto-3", "auto-2", "auto-4"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("the plan tier of each login reaches the account rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "switcher-"));
    const scopes = ["user:profile", "user:sessions:claude_code"];
    writeFileSync(join(dir, "a.json"), JSON.stringify({ claudeAiOauth: { scopes, rateLimitTier: "default_claude_max_5x" } }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ claudeAiOauth: { scopes } }));
    const rotation = createCloudAccountRotation({ accounts: () => listSwitcherCloudAccounts(dir) });
    expect(cloudSeats(rotation.rows(() => 0), () => ({ live: 0, young: 0 })).map((s) => s.tier)).toEqual(["default_claude_max_5x", null]);
    rmSync(dir, { recursive: true, force: true });
  });
});
