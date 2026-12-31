/**
 * @covers RUSTSRV-05
 * The registry, the snapshot, the topic resolver and the small registries of
 * `server/providers` against `src/registry`, on the same inputs.
 *
 *   cargo build --release --manifest-path native/server-providers/Cargo.toml
 *   bun test ./native/server-providers/parity
 */
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fastModeAvailable, fastModeCommand, fastModeMultiplier, readFastMode, sameFastMode } from "../../../server/providers/fast-mode";
import { listNativeUsage, readNativeUsage, recordTurnUsage, resetNativeUsage } from "../../../server/providers/native-usage-registry";
import { demoteAgentCli } from "../../../server/providers/agent-cli-priority";
import { applyUsageFallback, fallbackNotice, isBillingFailedError, isUsageExhaustedError, trailingFallbackNotice } from "../../../server/providers/usage-fallback";
import { providerNameForConfig } from "../../../server/providers/types";
import { providerLabel } from "../../../shared/provider-labels";
import { modelPrice } from "../../../shared/model-pricing";
import { apiCallCostUsd } from "../../../scripts/lib/usage/pricing";
import { bunAnswer, startDriver } from "./harness";

const driver = startDriver();
afterAll(() => driver.stop());

async function same(op: string, input: unknown, run: () => unknown) {
  expect({ input, ...(await driver.ask(op, input)) }).toEqual({ input, ...(await bunAnswer(run)) });
}

type Step = Record<string, unknown>;

async function bunScenario(world: unknown, steps: Step[]): Promise<unknown[]> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "registry-oracle.ts")], {
    stdin: new TextEncoder().encode(JSON.stringify({ world, steps })),
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, AI_PROVIDER: "" },
  });
  const text = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(text.trim().split("\n").at(-1)!);
}

/** Runs the steps on both and returns the answers, which must be equal. */
async function scenario(world: unknown, steps: Step[]) {
  const [rust, bun] = [await driver.ask("registry.scenario", { world, steps }), await bunScenario(world, steps)];
  const paired = (answers: unknown[]) => answers.map((answer, i) => ({ step: steps[i], answer }));
  expect(paired(rust.ok as unknown[])).toEqual(paired(bun));
  return bun as { ok?: any; err?: string }[];
}

const step = (op: string, rest: Record<string, unknown> = {}): Step => ({ op, ...rest });
const register = (type: string, rest: Record<string, unknown> = {}) => step("register", { config: { type, ...rest } });
const caps = ["streaming", "tools"];

test("an empty registry and unknown names answer the same errors", async () => {
  await scenario({}, [
    step("get"), step("get", { name: "" }), step("get", { name: "codex" }), step("tryGet"), step("tryGet", { name: "x" }),
    step("getDefault"), step("defaultName"), step("recompute"), step("list"), step("setDefault", { name: "codex" }),
    step("remove", { name: "codex" }), register("bogus"), step("alive", { session: "s" }), step("owner", { session: "s" }),
    step("sweep", { session: "s" }), step("pending", { session: "s" }), step("stopAll"),
  ]);
});

test("the default: order of preference, runtime, override and holds", async () => {
  await scenario({ specs: { claude: { connected: false }, codex: { capabilities: caps }, gemini: {}, jcode: {} } }, [
    register("claude", { apiKey: "" }), step("recompute"), step("defaultName"),
    register("acp", { name: "gemini", command: "gemini" }), step("recompute"), step("defaultName"),
    register("codex"), step("recompute"), step("defaultName"),
    step("world", { patch: { specs: { claude: { connected: false }, codex: { connected: false }, gemini: {}, jcode: {} } } }),
    step("recompute"), step("defaultName"),
    register("claude-code"), register("acp", { name: "jcode", command: "jcode" }),
    step("world", { patch: { runtime: "jcode" } }), step("recompute"), step("defaultName"),
    step("world", { patch: { held: ["gemini"] } }), step("defaultName"),
    step("setDefault", { name: "claude-code" }), step("world", { patch: { held: ["claude-code"] } }), step("defaultName"),
    step("world", { patch: { aiProvider: "Claude-Code" } }), step("defaultName"), step("recompute"),
    step("world", { patch: { aiProvider: "claude" } }), step("recompute"), step("defaultName"), step("list"),
    step("remove", { name: "claude" }), step("defaultName"), step("getDefault"),
  ]);
});

test("registering, replacing and configuring", async () => {
  await scenario({ specs: { muse: { createError: "no muse here" } } }, [
    register("codex"), register("claude", { apiKey: "a" }), register("codex"), step("list"),
    register("muse"), step("list"),
    step("configure", { config: { type: "claude", apiKey: "b" } }),
    step("configure", { config: { type: "openai", apiKey: "c" } }),
    step("built"), step("list"),
  ]);
});

test("the probes ask the owner of the session", async () => {
  await scenario({
    specs: {
      "claude-code": { owns: ["idle", "both"], alive: [], pending: [] },
      gemini: { owns: ["live", "both"], alive: ["live", "both"] },
      codex: { alive: ["ghost"], pending: ["queued"] },
    },
  }, [
    register("claude-code"), register("acp", { name: "gemini", command: "g" }), register("codex"),
    ...["idle", "live", "both", "ghost", "nobody"].flatMap((session) => ["owner", "alive", "sweep"].map((op) => step(op, { session }))),
    step("pending", { session: "queued" }), step("pending", { session: "idle" }),
    step("stopAll"), step("list"),
  ]);
});

test("initProviders registers what the machine can serve", async () => {
  const full = {
    bins: ["claude", "codex", "muse"], museSession: true, native: true, cloud: true, keys: { claude: "ck", openai: "ok" },
    endpoints: ["local", "free-router"], path: ["gemini"], claudeModel: "claude-x", codexModel: "gpt-x", museModel: "muse-x",
    env: { HOME: "/nonexistent", CODEX_WORKSPACE: "/w", TOPICS_CLAUDE_CLOUD_ACCOUNT: "auto-1" },
    acp: {
      merged: [{ name: "gemini", command: "gemini", args: [] }, { name: "jcode", command: "/opt/jcode" }, { name: "absent", command: "absent" }],
      declared: [], skipped: 2,
    },
  };
  const steps = [step("init"), step("built"), step("list"), step("defaultName"), step("freeModels"), step("acpAgents"), step("init"), step("built")];
  await scenario(full, steps);
  await scenario({ ...full, endpoints: [], acp: { ...full.acp, declared: ["jcode"] } }, steps);
  await scenario({ ...full, endpoints: [], runtime: "jcode", museSession: false }, steps);
  await scenario({ env: { HOME: "/nonexistent" } }, steps);
  await scenario({ env: { HOME: "/nonexistent", CODEX_BIN: "x", MUSE_BIN: "y" }, claudeCodeEnabled: true }, steps);
});

test("the snapshot the picker reads", async () => {
  const world = {
    specs: {
      codex: {
        capabilities: caps, models: ["a", "b"], defaultModel: "a", effortTier: "high", fastMode: { state: "off", reason: null, costMultiplier: 2 },
        contextWindows: { a: 200000 }, modelInfo: { a: { label: "A" } }, subscription: { type: "pro", tier: null },
        diagnose: { status: "ready", binaryPath: "bin", version: "1.0", requirements: [{ key: "k", label: "K", present: true }] },
      },
      "claude-code": { diagnose: "probe failed", capabilities: caps },
      gemini: { connected: false },
      "direct-x": { label: "My endpoint", models: [], diagnose: { status: "unavailable", requirements: [], lastError: "down" } },
    },
  };
  await scenario(world, [
    register("acp", { name: "gemini", command: "g" }), register("openai-compatible", { endpoint: { id: "x" } }),
    register("codex"), register("claude-code"), step("recompute"),
    step("snapshot"), step("settle"), step("snapshot"), step("refresh", { name: "codex" }), step("refresh"), step("snapshot"),
    step("patch", { name: "codex", patch: { fastMode: { state: "on", reason: null, costMultiplier: 2 }, extra: 1 } }),
    step("patch", { name: "nobody", patch: { x: 1 } }), step("snapshot"),
    step("invalidate", { name: "codex" }), step("snapshot"), step("settle"), step("snapshot"),
    step("remove", { name: "gemini" }), step("snapshot"),
    step("refresh", { name: "gemini" }), step("snapshot"),
  ]);
});

test("which provider answers a chat", async () => {
  const world = {
    specs: {
      topics: { models: ["claude-a"], diagnose: { status: "ready", requirements: [] } },
      codex: {}, "claude-code": {},
    },
  };
  const topics = [
    null, {}, { provider: "" }, { provider: "codex" }, { provider: "claude-code-team" }, { provider: "claude-code", model: "claude-a" },
    { provider: "claude-code", model: "claude-z" }, { provider: "claude-code", topicsRouting: false }, { provider: "topics" },
    { provider: "topics", topicsRouting: false }, { provider: "missing" }, { provider: "missing", topicsRouting: false },
    { topicsRouting: true, model: "claude-a" }, { topicsRouting: true, model: "gpt-x" }, { topicsRouting: false, model: "claude-a" },
  ];
  const resolves = topics.map((topic) => step("resolve", { topic }));
  await scenario(world, [...resolves]);
  await scenario(world, [register("codex"), register("claude-code"), step("recompute"), ...resolves]);
  await scenario(world, [register("native"), register("codex"), register("claude-code"), step("recompute"), step("snapshot"), step("settle"), ...resolves,
    step("world", { patch: { specs: { topics: { connected: false }, codex: {}, "claude-code": {} } } }), ...resolves]);
});

test("names and labels", async () => {
  for (const config of [{ type: "native" }, { type: "openai-compatible", endpoint: { id: "a-b" } }, { type: "acp", name: "goose" }, { type: "codex" }]) {
    await same("registry.providerName", config, () => providerNameForConfig(config as never));
  }
  for (const name of ["claude", "claude-code", "codex", "openai", "gemini", "jcode", "muse", "topics", "goose", "direct-x", "", "écho", "constructor"]) {
    await same("registry.label", name, () => providerLabel(name));
  }
});

test("fast mode", async () => {
  const statuses = [null, { state: "off", reason: null }, { state: "on", reason: null }, { state: "cooldown", reason: null }, { state: "off", reason: "pending" }];
  const events = [null, 3, "x", [], {}, { fast_mode_state: "off" }, { fast_mode_state: "warp" }, { fast_mode_state: 1 },
    { fast_mode_state: "on", fast_mode_disabled_reason: "free" }, { fast_mode_state: "off", fast_mode_disabled_reason: "new_reason" }];
  for (const [i, event] of events.entries()) {
    const a = statuses[i % statuses.length]!;
    for (const b of statuses) {
      for (const want of [true, false]) {
        await same("registry.fastMode", { event, a, b, want }, () => ({
          read: readFastMode(event),
          available: fastModeAvailable(a as never),
          same: sameFastMode(a as never, b as never),
          command: fastModeCommand(a as never, want),
        }));
      }
    }
  }
  for (const model of [null, "", "claude-opus-5", "claude-opus-5-5", "claude-sonnet-5", "gpt-4o", "llama"]) {
    const row = model ? modelPrice(model) : null;
    const rates = row ? [row.output, row.fast?.output ?? null] : null;
    await same("registry.fastModeMultiplier", { model, rates }, () => fastModeMultiplier(model));
  }
});

test("a spent plan moves the chat", async () => {
  const names = ["claude-code", "codex", "muse", "claude", "openai", "topics", "gemini"];
  const candidates = names.map((name) => ({ name, connected: true, streams: true }));
  const errors = ["", "boom", "Usage limit reached", "usage window exhausted", "Your credit balance is too low", "HTTP 402",
    "status 402", "status 4021", "payment required", "x\n\nIl limite d'uso di a è esaurito: questa chat passa a b e il messaggio.\nfine",
    `usage limit\n\n${fallbackNotice("codex", "claude")}`];
  for (const error of errors) {
    for (const [current, held, tools, offline] of [
      ["codex", [], null, []], ["claude-code", [], null, []], ["claude-code", ["codex", "muse"], null, []],
      ["codex", [], [], []], ["openai", names, null, []], ["codex", [], null, ["claude-code", "muse"]], ["x", [], ["a"], []],
    ] as [string, string[], string[] | null, string[]][]) {
      const list = candidates.map((c) => ({ ...c, connected: !offline.includes(c.name), streams: c.name !== "muse" || held.length === 0 }));
      const topic = { provider: current, model: "m", tools };
      await same("registry.usageFallback", { error, current, held, candidates: list, topic }, () => {
        const mine = { ...topic };
        const next = applyUsageFallback({ error, currentProvider: current, topic: mine, candidates: list, isHeld: (n) => held.includes(n) });
        return {
          next, provider: mine.provider, model: mine.model, exhausted: isUsageExhaustedError(error), billing: isBillingFailedError(error),
          notice: fallbackNotice(current, "x"), trailing: trailingFallbackNotice(error),
        };
      });
    }
  }
});

test("usage of the native runtime", async () => {
  const usage = (n: number) => ({ input: n, output: n + 1, cacheRead: n * 2, cacheWrite: n * 3, cacheWrite1h: n });
  const runs = [
    [["a", "claude-opus-5", 10], ["a", "claude-haiku-5-5", 200000], ["b", "llama", 5], ["b", "claude-opus-5", 5], ["", "claude-opus-5", 1], ["c", null, 0]],
    [...Array.from({ length: 205 }, (_, i) => [`s${i}`, "claude-sonnet-5", i]), ["s6", "claude-sonnet-5", 1], ["s206", null, 1]],
  ] as [string, string | null, number][][];
  for (const run of runs) {
    const turns = run.map(([session, model, n]) => ({ session, model, usage: usage(n), cost: apiCallCostUsd(model, usage(n)) }));
    for (const read of ["a", "b", "s0", "missing"]) {
      await same("registry.nativeUsage", { turns, read }, () => {
        resetNativeUsage();
        for (const t of turns) recordTurnUsage(t.session, t.usage, t.model ?? undefined);
        return { list: listNativeUsage(), read: readNativeUsage(read) };
      });
    }
  }
});

describe("the priority of an agent's CLI", () => {
  test("demotes a card's session or an agent's worktree, and no other", async () => {
    for (const pid of [null, 0, 42]) {
      for (const session of ["card", "chat"]) {
        for (const cwd of ["/wt", "/repo"]) {
          const input = { session, cwd, pid, dispatched: "card", agentCwd: "/wt" };
          await same("registry.demote", input, () => {
            const pids: number[] = [];
            const demoted = demoteAgentCli(session, cwd, pid ?? undefined, {
              isDispatched: (s) => s === "card", isAgentCwd: (c) => c === "/wt", demote: (p) => void pids.push(p),
            });
            return { demoted, pids };
          });
        }
      }
    }
  });
});
