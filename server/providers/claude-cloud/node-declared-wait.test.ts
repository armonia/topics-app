/**
 * A cloud session that has to wait goes back to waiting, not to review (card 8676a06f, 28-29/12).
 *
 * @covers KANBAN-CLOUD-WAIT-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CloudApi, setCloudApiBase, type CloudEvent, type FetchLike } from "./api";
import { declaredWait } from "./declared-wait";
import { createCloudNodeClient, type GitRun } from "./node";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => setCloudApiBase(null));

/** A session that ends with `result`; origin holds the asked branch only when `pushed`. */
async function finished(result: string, pushed: boolean) {
  const events: CloudEvent[] = [];
  let branch = "";
  let prompt = "";
  const f: FetchLike = async (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (path === "/v1/environment_providers") return json({ environments: [{ environment_id: "env_x", kind: "anthropic_cloud", state: "active" }] });
    if (path === "/v1/sessions" && init?.method === "POST") {
      const created = JSON.parse(String(init.body));
      branch = created.session_context.outcomes[0].git_info.branches[0];
      prompt = created.events[0].data.message.content;
      return json({ id: "session_w" });
    }
    if (init?.method === "POST") return json({});
    return json({ data: events.splice(0), has_more: false });
  };
  const git: GitRun = async (args) => {
    const stdout = args.includes("--symref")
      ? "ref: refs/heads/main\tHEAD\n"
      : pushed && args.at(-1) === `refs/heads/${branch}` ? `${"a".repeat(40)}\t${args.at(-1)}\n` : "";
    return { code: 0, stdout, stderr: "" };
  };
  const node = createCloudNodeClient({ api: new CloudApi(async () => ({ accessToken: "t", orgUuid: "o" }), f), repoPathOfTask: () => null, git });
  const { runId } = await node.createRun({ body: { originTaskId: "8676a06f0000", originUrl: "https://github.com/o/r", text: "card", description: "", model: "claude-code:sonnet", effort: "low" } });
  await node.readRun({ runId });
  events.push({ type: "result", subtype: "success", uuid: "w1", result });
  return { report: await node.readRun({ runId }), branch, prompt };
}

describe("a cloud session that declares a wait", () => {
  test("with a pushed branch: todo + waiting with the reason, branch kept", async () => {
    const { report, branch, prompt } = await finished("My part is ready.\n\n`TOPICS-WAIT 40: the other delivery is not on main yet`\n", true);
    expect(prompt).toContain("TOPICS-WAIT <minuti>: <motivo>");
    expect(report).toMatchObject({
      status: "todo", dispatchState: "waiting", dispatchError: null,
      reason: "the other delivery is not on main yet", waitMinutes: 40, deliveryBranch: branch,
    });
    expect(report.comments[0]!.content).toContain("My part is ready.");
    expect(report.comments[0]!.content).not.toContain("TOPICS-WAIT");
    expect(report.comments[0]!.kind).not.toBe("delivery");
  });

  test("with nothing pushed: it waits too", async () => {
    const { report } = await finished("TOPICS-WAIT 15: nothing to start from yet", false);
    expect(report).toMatchObject({ status: "todo", dispatchState: "waiting", waitMinutes: 15, deliveryBranch: null });
  });

  test("the form quoted before the summary is not a declared wait", () => {
    expect(declaredWait("The form is:\nTOPICS-WAIT 40: reason\nDone and verified.")).toBeNull();
    expect(declaredWait("Done.\n**TOPICS-WAIT 40: the CI**")).toEqual({ minutes: 40, reason: "the CI", rest: "Done." });
  });
});
