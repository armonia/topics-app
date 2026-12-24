/** @covers FREE-01 */
import { describe, expect, test } from "bun:test";
import { createBilledFreeGateVerifier, parseFreeGateAnswer, runFreeGate } from "./free-gate";
import { FREE_GATE_FALLBACK_MARK, FREE_GATE_REJECT_MARK, freeRouteVerdict, countFreeGateRejections } from "../../shared/free-models";

function card(model: string | null = "jcode:free-auto") {
  const thread: Array<{ content: string }> = [];
  const state = { model };
  const deps = (approve: boolean, reason = "manca il test della lingua ja") => ({
    verify: async () => ({ approve, reason }),
    addComment: (content: string) => { thread.push({ content }); },
    setModel: (m: string | null) => { state.model = m; },
  });
  const run = (approve: boolean) => runFreeGate(
    { task: { id: "t", text: "Tradurre il README", description: null, model: state.model }, comments: thread, checksOk: true, cwd: "/tmp" },
    deps(approve),
  );
  return { thread, state, run };
}

describe("free gate", () => {
  test("a gate rejection sends the card back to a paid model at the second one, with the reason in the thread", async () => {
    const c = card();
    expect((await c.run(false)).pass).toBe(false);
    expect(c.state.model).toBe("jcode:free-auto");
    expect((await c.run(false)).pass).toBe(false);
    expect(c.state.model).toBeNull();
    expect(c.thread.map((t) => t.content.split(" ")[0])).toHaveLength(3);
    expect(c.thread[2]!.content).toStartWith(FREE_GATE_FALLBACK_MARK);
    expect(c.thread[2]!.content).toContain("manca il test della lingua ja");
    // And the route rule now keeps the card paid.
    expect(freeRouteVerdict({ board: { id: "topics-app-x" }, text: "Tradurre il README", gateRejections: countFreeGateRejections(c.thread) }).free).toBe(false);
  });

  test("an approving paid verifier lets a green delivery through and writes nothing", async () => {
    const c = card();
    expect((await c.run(true)).pass).toBe(true);
    expect(c.thread).toHaveLength(0);
  });

  test("a paid model's delivery is not the gate's business", async () => {
    const c = card("claude-opus-5");
    const r = await c.run(false);
    expect(r).toEqual({ pass: true, applies: false });
  });

  test("a red bar stays red without asking the verifier", async () => {
    let asked = 0;
    const r = await runFreeGate(
      { task: { id: "t", text: "x", description: null, model: "jcode:free-auto" }, comments: [], checksOk: false, cwd: "/tmp" },
      { verify: async () => { asked++; return { approve: true, reason: "" }; }, addComment: () => {}, setModel: () => {} },
    );
    expect(r.pass).toBe(false);
    expect(asked).toBe(0);
  });
});

describe("paid verifier", () => {
  test("never asks jcode, skips held and disconnected runtimes, reads the first JSON answer", async () => {
    const asked: string[] = [];
    const verify = createBilledFreeGateVerifier({
      getProvider: (name) => ({
        connected: name !== "topics",
        complete: async () => { asked.push(name); return { content: 'ok {"approve": false, "reason": "tocca file non richiesti"}' }; },
      }),
      isHeld: (p) => p === "claude-code",
      diff: async () => "diff --git a/x b/x",
    });
    expect(await verify({ taskId: "t", cwd: "/tmp", title: "t", description: null })).toEqual({ approve: false, reason: "tocca file non richiesti" });
    expect(asked).toEqual(["codex"]);
  });
  test("a runtime that never answers is given a limit, and the next one reads the diff", async () => {
    const asked: string[] = [];
    const verify = createBilledFreeGateVerifier({
      getProvider: (name) => ({
        connected: true,
        // Stuck: it ends only by its limit, here already spent.
        complete: (_m, o) => {
          asked.push(name);
          if (name === "codex") return Promise.resolve({ content: '{"approve": false, "reason": "read"}' });
          return new Promise((_resolve, reject) => { if (o.timeoutMs > 0) reject(new Error("no answer in time")); });
        },
      }),
      isHeld: () => false,
      diff: async () => "diff --git a/x b/x",
    });
    expect(await verify({ taskId: "t", cwd: "/tmp", title: "t", description: null })).toEqual({ approve: false, reason: "read" });
    expect(asked).toEqual(["claude-code", "topics", "codex"]);
  }, 2_000);
  test("an empty diff is a rejection", async () => {
    const verify = createBilledFreeGateVerifier({ getProvider: () => undefined, isHeld: () => false, diff: async () => "" });
    expect((await verify({ taskId: "t", cwd: "/tmp", title: "t", description: null }))?.approve).toBe(false);
  });
  test("parseFreeGateAnswer", () => {
    expect(parseFreeGateAnswer('{"approve": true, "reason": "ok"}')).toEqual({ approve: true, reason: "ok" });
    expect(parseFreeGateAnswer("boh")).toBeNull();
    expect(parseFreeGateAnswer('{"approve": "yes"}')).toBeNull();
  });
});
void FREE_GATE_REJECT_MARK;
