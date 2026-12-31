/**
 * @covers KANBAN-76
 * With several accounts, a repository the GitHub app cannot reach is that card's answer:
 * no account loses its seats for it, and the card leaves the cloud with reason cloud_repo.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CloudApi, setCloudApiBase, type FetchLike } from "./api";
import type { CloudAccountBlock, CloudAccountRotation } from "../../../scripts/lib/auth/accounts";
import { createCloudNodeClient } from "./node";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => setCloudApiBase(null));

const body = { originTaskId: "abcdef1234567890", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/o/closed", baseBranch: "main" };

describe("repository refusal with an account rotation", () => {
  test("no account is blocked and the card gets cloud_repo", async () => {
    const f: FetchLike = async (url, init) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/v1/environment_providers") return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state: "active" }] }));
      if (path === "/v1/sessions" && init?.method === "POST") return new Response("GitHub repository access check failed for o/closed", { status: 400 });
      return new Response("?", { status: 404 });
    };
    const api = new CloudApi(async (pin) => ({ accessToken: "t", orgUuid: "o", accountId: pin ?? "a" }), f);
    const blocks: Array<{ account: string; kind: CloudAccountBlock }> = [];
    const rotation = { order: () => ["acc-a", "acc-b"], block: (account: string, kind: CloudAccountBlock) => { blocks.push({ account, kind }); } } as unknown as CloudAccountRotation;
    const node = createCloudNodeClient({ api, repoPathOfTask: () => null, rotation, now: () => 1_000_000 });
    const err = await node.createRun({ body }).catch((e) => e);
    expect(err.reason).toBe("cloud_repo");
    expect(blocks).toEqual([]);
  });
});
