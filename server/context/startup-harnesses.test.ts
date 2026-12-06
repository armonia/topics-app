// @covers CTX-START-03
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ContextEnvelope } from "../../shared/context-envelope";
import { createHarnessStartupRouter } from "../routes/harness-startup";
import { latestJcode, listRollouts, measureCodexRollout, measureJcodeRecord, measureNative, readRolloutHead } from "./startup-harnesses";

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "startup-harnesses-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const envelope = (): ContextEnvelope => ({
  topicId: "t1", sessionKey: "k", providerName: "claude", providerStrategy: "history-aware",
  sessionMeta: { workingDir: "/work/app", modelName: "m1" },
  systemBlocks: [
    { id: "template:CLAUDE.md", label: "CLAUDE.md", category: "template", content: "x".repeat(4000), tokens: 1000, enabled: true, countInBudget: true, editable: false, injectedByTopicsApp: true, sourceUri: "/work/app/CLAUDE.md" },
    { id: "memory:topic", label: "memory", category: "memory", content: "y".repeat(1000), tokens: 250, enabled: true, countInBudget: true, editable: true, injectedByTopicsApp: true },
    { id: "template:off", label: "off", category: "template", content: "z".repeat(9000), tokens: 2250, enabled: false, countInBudget: true, editable: false, injectedByTopicsApp: true },
  ],
  history: [], userMessage: { content: "hello there" },
  diagnostics: { totalTokens: 1500, assembledAt: 1_700_000_000_000 } as ContextEnvelope["diagnostics"],
});

describe("native engine", () => {
  test("layers come from the assembled blocks and add up to the recorded count", () => {
    const s = measureNative(envelope(), [{ text: "two rules disagree", sources: ["/work/app/CLAUDE.md line 3", "other"] }]);
    expect(s.harness).toBe("topics");
    expect(s.estimated).toBe(false);
    expect(s.total).toBe(1500);
    expect(s.layers.reduce((n, l) => n + l.tokens, 0)).toBe(1500);
    expect(s.layers.find((l) => l.id === "native:template:off")).toBeUndefined();
    expect(s.layers.find((l) => l.label === "CLAUDE.md")?.conflicts).toEqual(["two rules disagree"]);
    expect(s.layers.some((l) => l.deny)).toBe(false);
  });

  test("the tools offered on the turn are their own layer", () => {
    const s = measureNative(envelope(), [], 2900);
    const tools = s.layers.find((l) => l.id === "native:tools");
    expect(tools?.group).toBe("tools");
    expect(tools?.tokens).toBeGreaterThan(0);
    expect(s.layers.reduce((n, l) => n + l.tokens, 0)).toBe(1500);
    expect(measureNative(envelope()).layers.some((l) => l.id === "native:tools")).toBe(false);
  });
});

const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", type, payload });
const rollout = (withCount: boolean) => [
  line("session_meta", { id: "abc", cwd: "/work/app", base_instructions: { text: "b".repeat(3000) } }),
  line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /work/app\n" + "a".repeat(2000) }] }),
  line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "fix the bug" }] }),
  ...(withCount ? [line("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: 2000 } } })] : []),
].join("\n") + "\n";

describe("codex", () => {
  test("a rollout is measured by layer with the first token count", async () => {
    const dir = join(root, "2026", "12", "01");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rollout-2026-12-01T10-00-00-abc.jsonl"), rollout(true));
    const [file] = listRollouts(root);
    const s = measureCodexRollout(await readRolloutHead(file!.path), file!.session)!;
    expect(s.harness).toBe("codex");
    expect(s.total).toBe(2000);
    expect(s.estimated).toBe(false);
    expect(s.layers.map((l) => l.kind)).toEqual(["harness", "instruction-file", "prompt"]);
    expect(s.layers.find((l) => l.kind === "instruction-file")?.path).toBe("/work/app/AGENTS.md");
  });
  test("a real-shaped rollout: bare AGENTS.md header, tools layer, null count stops at the first turn", async () => {
    const dir = join(root, "2026", "12", "02");
    mkdirSync(dir, { recursive: true });
    const msg = (role: string, text: string) => line("response_item", { type: "message", role, content: [{ type: "input_text", text }] });
    const lines = [
      line("session_meta", { id: "r", cwd: "/work/app" }),
      line("response_item", { type: "additional_tools", role: "developer", tools: [{ name: "shell", description: "x".repeat(400) }] }),
      msg("developer", "You are Codex. " + "d".repeat(1000)),
      msg("user", "# AGENTS.md instructions\n\n<INSTRUCTIONS>\n" + "a".repeat(2000)),
      msg("user", "fix the bug"),
      line("event_msg", { type: "token_count", info: null }),
      line("event_msg", { type: "task_complete" }),
      ...Array.from({ length: 50 }, () => msg("user", "later turn")),
    ].join("\n") + "\n";
    const path = join(dir, "rollout-2026-12-02T10-00-00-r.jsonl");
    writeFileSync(path, lines);
    const head = await readRolloutHead(path);
    expect(head.length).toBe(7);
    const s = measureCodexRollout(head, "r")!;
    expect(s.estimated).toBe(true);
    expect(s.layers.map((l) => l.kind).sort()).toEqual(["builtin-tools", "harness", "instruction-file", "prompt"]);
    expect(s.layers.find((l) => l.kind === "instruction-file")?.path).toBe("/work/app/AGENTS.md");
  });
  test("without a token count the total is an estimate", () => {
    const s = measureCodexRollout(rollout(false).trim().split("\n").map((l) => JSON.parse(l)))!;
    expect(s.estimated).toBe(true);
  });
});

describe("jcode", () => {
  test("a record without the request is not a measure", () => {
    expect(measureJcodeRecord({ id: "s", messages: [] })).toBeNull();
    mkdirSync(join(root, "sessions"));
    writeFileSync(join(root, "sessions", "s.json"), JSON.stringify({ id: "s", messages: [] }));
    expect(latestJcode(root)).toEqual({ startup: null, sessions: 1 });
  });
  test("a record that carries the request is measured", () => {
    const s = measureJcodeRecord({ id: "s", system_prompt: "p".repeat(300), messages: [{ content: "hi" }] })!;
    expect(s.harness).toBe("jcode");
    expect(s.layers.map((l) => l.kind)).toEqual(["harness", "prompt"]);
  });
});

describe("GET /api/harness-startup?harness=", () => {
  const router = (over: Parameters<typeof createHarnessStartupRouter>[1]) =>
    createHarnessStartupRouter({ json: (d: unknown, status = 200) => new Response(JSON.stringify(d), { status }), requestIdentity: () => ({ role: "owner", deviceId: null }) }, over);
  const get = async (r: ReturnType<typeof router>, q: string) => {
    const url = new URL(`http://x/api/harness-startup${q}`);
    const res = (await r(new Request(url) as never, url, url.pathname, "GET")) as Response;
    return { status: res.status, data: await res.json() };
  };
  const deps = { configHome: () => root, now: () => new Date(), codexRoot: () => join(root, "codex"), jcodeHome: () => join(root, "jcode"), latestEnvelope: () => null, conflicts: () => [] };

  test("jcode with sessions and no request says what is missing and offers no switch", async () => {
    mkdirSync(join(root, "jcode", "sessions"), { recursive: true });
    writeFileSync(join(root, "jcode", "sessions", "s.json"), "{}");
    const { data } = await get(router(deps), "?harness=jcode");
    expect(data.latest).toBeNull();
    expect(data.missing.reason).toBe("no-request");
    expect(data.switchable).toBe(false);
  });
  test("codex over HTTP, native with nothing sent, and an unknown harness", async () => {
    const dir = join(root, "codex", "2026", "12", "01");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "rollout-x-abc.jsonl"), rollout(true));
    const r = router(deps);
    const codex = await get(r, "?harness=codex");
    expect(codex.data.latest.total).toBe(2000);
    expect(codex.data.switchable).toBe(false);
    expect((await get(r, "?harness=topics")).data.missing.reason).toBe("no-session");
    expect((await get(r, "?harness=nope")).status).toBe(400);
  });
});
