/** @covers SUBAGENT-08, SUBAGENT-09, SUBAGENT-10, SUBAGENT-38 */
import { describe, expect, test } from "bun:test";
import type { AgentProfile } from "./agent-profiles";
import { isClaudeModel, isTasteWork, resolveSubagentLaunch, withDirectWorkPreamble } from "./subagent-launch";
import { newestClaudeId } from "../providers/native/model-catalog";

/** The plain sub-agent default the server resolves: the newest Sonnet served (the floor, offline). */
const PLAIN_SUBAGENT_MODEL = newestClaudeId("sonnet");

const scout: AgentProfile = { name: "scout", description: "Sweep.", model: "sonnet", effort: "low", source: "user", path: "/h/scout.md" };
const oracle: AgentProfile = { name: "oracle", description: "Hard question.", model: null, effort: "max", source: "user", path: "/h/oracle.md" };
const userWorker: AgentProfile = { name: "worker", description: "Mechanical stage.", model: "sonnet", effort: null, source: "user", path: "/h/worker.md" };
const projectWorker: AgentProfile = { name: "worker", description: "Mechanical stage.", model: "sonnet", effort: null, source: "project", path: "/proj/worker.md" };
const profiles = new Map([["scout", scout], ["oracle", oracle], ["worker", userWorker]]);
const sonnetParent = { model: "claude-sonnet-5-5[1m]", effort: "xhigh" };

function launch(
  call: Record<string, unknown>,
  parent: { model: string | null; effort: string | null; belongsToTask?: boolean } = sonnetParent,
  profileMap: ReadonlyMap<string, AgentProfile> = profiles,
  taskSubagentModel?: string | null,
) {
  const r = resolveSubagentLaunch({ call, profiles: profileMap, parent, taskSubagentModel });
  if (!r.ok) throw new Error(r.error);
  return r.launch;
}

describe("resolveSubagentLaunch", () => {
  test("a model named by the call goes to the CLI as is", () => {
    const l = launch({ model: "sonnet" });
    expect(l).toMatchObject({ model: "sonnet", modelSource: "call", agent: null });
    expect(l.args).toEqual(["--model", "sonnet", "--effort", "xhigh"]);
  });

  test("without model or agent_type the child starts on plain sonnet, never [1m]", () => {
    for (const parentModel of ["claude-opus-5-5", "claude-opus-5-5[1m]", "claude-sonnet-5-5[1m]"]) {
      const l = launch({}, { model: parentModel, effort: "xhigh" });
      expect(l).toMatchObject({ model: PLAIN_SUBAGENT_MODEL, modelSource: "plain" });
      expect(l.args.slice(0, 2)).toEqual(["--model", PLAIN_SUBAGENT_MODEL]);
    }
  });

  test("an explicit opus keeps Opus; oracle keeps its profile's model", () => {
    const opusParent = { model: "claude-opus-5-5", effort: "xhigh" };
    expect(launch({ model: "opus" }, opusParent)).toMatchObject({ model: "opus", modelSource: "call" });
    expect(launch({ agentType: "oracle" }, opusParent)).toMatchObject({ model: "claude-opus-5-5", modelSource: "parent" });
    const verifier: AgentProfile = { name: "verifier", description: "Refute.", model: "opus", effort: "xhigh", source: "user", path: "/h/v.md" };
    expect(launch({ agentType: "verifier" }, opusParent, new Map([["verifier", verifier]]))).toMatchObject({ model: "opus", modelSource: "profile" });
  });

  const opusParent = { model: "claude-opus-5-5", effort: "xhigh" };
  const spawn = (call: Record<string, unknown>, prompt: string) => {
    const r = resolveSubagentLaunch({ call, profiles, parent: opusParent, prompt });
    if (!r.ok) throw new Error(r.error);
    return r.launch;
  };

  test("a profile-less spawn with an explicit inherit on a mechanical prompt starts on Sonnet", () => {
    expect(spawn({ model: "inherit" }, "rename the helper and update the imports")).toMatchObject({ model: PLAIN_SUBAGENT_MODEL, modelSource: "plain" });
  });

  test("a profile-less spawn with an explicit inherit on a taste prompt starts on Opus, in a chat too", () => {
    expect(spawn({ model: "inherit" }, "redesign the landing layout")).toMatchObject({ model: "opus", modelSource: "taste" });
  });

  test("a profile-less spawn with a written opus starts on Opus", () => {
    expect(spawn({ model: "opus" }, "rename the helper and update the imports")).toMatchObject({ model: "opus", modelSource: "call" });
  });

  test("a parent on a GPT model hands nothing down, and says why", () => {
    const l = launch({ model: "inherit" }, { model: "gpt-5.6-sol", effort: "xhigh" });
    expect(l.model).toBeNull();
    expect(l.modelSource).toBe("default");
    expect(l.modelNote).toBe("default (parent model gpt-5.6-sol is not a Claude model)");
    expect(l.args).not.toContain("--model");
  });

  test("a parent whose model is unknown gets the cheap default, never the engine's own", () => {
    const l = launch({}, { model: null, effort: null });
    expect(l).toMatchObject({ model: PLAIN_SUBAGENT_MODEL, modelSource: "plain", effort: null });
  });

  test("a profile with no model never follows a parent onto the long-window Opus", () => {
    const l = launch({ agentType: "oracle" }, { model: "claude-opus-5-5[1m]", effort: null });
    expect(l).toMatchObject({ model: "claude-opus-5-5", modelSource: "parent" });
  });

  test("the scout profile brings its model and effort, passed explicitly", () => {
    const l = launch({ agentType: "scout" });
    expect(l).toMatchObject({ model: "sonnet", modelSource: "profile", effort: "low", effortSource: "profile", agent: "scout" });
    expect(l.args).toEqual(["--model", "sonnet", "--agent", "scout", "--effort", "low"]);
  });

  test("an explicit opus beats the profile's model", () => {
    const l = launch({ agentType: "scout", model: "opus" });
    expect(l).toMatchObject({ model: "opus", modelSource: "call", effort: "low" });
  });

  test("a profile with no model inherits the parent's", () => {
    expect(launch({ agentType: "oracle" })).toMatchObject({ model: "claude-sonnet-5-5[1m]", modelSource: "parent", effort: "max" });
  });

  test("the parent topic's effort reaches the child when nothing else names one", () => {
    expect(launch({}, { model: "claude-opus-5[1m]", effort: "medium" })).toMatchObject({ effort: "medium", effortSource: "parent" });
    expect(launch({ effort: "high" }, { model: "claude-opus-5[1m]", effort: "medium" })).toMatchObject({ effort: "high", effortSource: "call" });
  });

  test("unknown values are refused with the accepted ones", () => {
    const model = resolveSubagentLaunch({ call: { model: "gpt-5" }, profiles, parent: sonnetParent });
    expect(model).toEqual({ ok: false, error: 'unknown model "gpt-5": use one of inherit, sonnet, opus, fable, haiku' });
    const effort = resolveSubagentLaunch({ call: { effort: "ultra" }, profiles, parent: sonnetParent });
    expect(effort.ok).toBe(false);
    const agent = resolveSubagentLaunch({ call: { agentType: "nobody" }, profiles, parent: sonnetParent });
    expect(agent).toEqual({ ok: false, error: 'unknown agent_type "nobody": use one of oracle, scout, worker' });
  });

  test("the user's worker profile inherits the parent's model in a plain chat", () => {
    const l = launch({ agentType: "worker" });
    expect(l).toMatchObject({ model: "claude-sonnet-5-5[1m]", modelSource: "parent" });
  });

  test("the user's worker profile keeps its Sonnet inside a board task", () => {
    const l = launch({ agentType: "worker" }, { ...sonnetParent, belongsToTask: true });
    expect(l).toMatchObject({ model: "sonnet", modelSource: "profile" });
  });

  test("a project's own worker profile is honoured even in a plain chat", () => {
    const l = launch({ agentType: "worker" }, sonnetParent, new Map([["worker", projectWorker]]));
    expect(l).toMatchObject({ model: "sonnet", modelSource: "profile" });
  });

  test("an explicit call model still beats the chat default for worker", () => {
    const l = launch({ agentType: "worker", model: "opus" });
    expect(l).toMatchObject({ model: "opus", modelSource: "call" });
  });

  test("a configured task floor overrides the worker profile's Sonnet inside a board task", () => {
    const l = launch({ agentType: "worker" }, { ...sonnetParent, belongsToTask: true }, profiles, "opus");
    expect(l).toMatchObject({ model: "opus", modelSource: "task" });
  });

  test("the default profile's delegate model also applies to a chat outside a board task", () => {
    const l = launch({ agentType: "worker" }, sonnetParent, profiles, "opus");
    expect(l).toMatchObject({ model: "opus", modelSource: "task" });
    const none = launch({}, sonnetParent, profiles, null);
    expect(none.modelSource).not.toBe("task");
  });

  test("an explicit call model still beats the task floor", () => {
    const l = launch({ agentType: "worker", model: "sonnet" }, { ...sonnetParent, belongsToTask: true }, profiles, "opus");
    expect(l).toMatchObject({ model: "sonnet", modelSource: "call" });
  });

  test("the task floor also lifts a plain chat with no profile at all", () => {
    const l = launch({}, { ...sonnetParent, belongsToTask: true }, profiles, "opus");
    expect(l).toMatchObject({ model: "opus", modelSource: "task" });
  });

  const tasteLaunch = (call: Record<string, unknown>, prompt: string, belongsToTask: boolean, floor: string | null = null) => {
    const r = resolveSubagentLaunch({ call, profiles, parent: { ...sonnetParent, belongsToTask }, taskSubagentModel: floor, prompt });
    if (!r.ok) throw new Error(r.error);
    return r.launch;
  };

  test("a taste task inside a card starts on Opus even through the worker profile, with no setting", () => {
    const l = tasteLaunch({ agentType: "worker" }, "rifai la grafica della slide 3", true);
    expect(l).toMatchObject({ model: "opus", modelSource: "taste" });
    expect(l.args.slice(0, 2)).toEqual(["--model", "opus"]);
  });

  test("a taste task inside a card lifts an explicit sonnet call", () => {
    expect(tasteLaunch({ model: "sonnet" }, "redesign the landing layout", true)).toMatchObject({ model: "opus" });
  });

  test("a mechanical task inside a card keeps the worker profile's model", () => {
    expect(tasteLaunch({ agentType: "worker" }, "rename the helper and update the imports", true)).toMatchObject({ model: "sonnet", modelSource: "profile" });
  });

  test("taste work never lowers a higher explicit pick", () => {
    expect(tasteLaunch({ model: "fable" }, "redesign the landing layout", true)).toMatchObject({ model: "fable", modelSource: "call" });
  });

  test("taste work lifts a full Sonnet or Haiku id too, from the parent", () => {
    expect(tasteLaunch({}, "redesign the landing layout", true)).toMatchObject({ model: "opus", modelSource: "taste" });
  });

  test("taste work lifts a profile that names a full Sonnet id", () => {
    const full = new Map(profiles);
    full.set("worker", { ...profiles.get("worker")!, model: "claude-sonnet-5-5" });
    const r = resolveSubagentLaunch({ call: { agentType: "worker" }, profiles: full, parent: { ...sonnetParent, belongsToTask: true }, taskSubagentModel: null, prompt: "redesign the landing layout" });
    if (!r.ok) throw new Error(r.error);
    expect(r.launch).toMatchObject({ model: "opus", modelSource: "taste" });
  });

  test("ambiguous words are not taste work", () => {
    for (const p of ["copy the file to the output dir", "fix the css build step", "polish the retry loop", "wire the ui test runner"]) {
      expect(isTasteWork(p)).toBe(false);
    }
  });

  test("outside a card a lone ambiguous word is not taste work", () => {
    const mechanical = [
      "update the newsletter cron job retry",
      "add a layout migration to the sqlite schema",
      "count the slide files",
      "rename the visualizer helper",
      "update the styling of the eslint config",
      "designated owners",
    ];
    for (const p of mechanical) {
      expect(isTasteWork(p, { strict: true })).toBe(false);
      expect(tasteLaunch({ model: "inherit" }, p, false)).toMatchObject({ model: PLAIN_SUBAGENT_MODEL, modelSource: "plain" });
    }
  });

  test("outside a card two taste clues keep the work on Opus", () => {
    const p = "redesign the landing hero copy and visuals";
    expect(isTasteWork(p, { strict: true })).toBe(true);
    expect(tasteLaunch({ model: "inherit" }, p, false)).toMatchObject({ model: "opus", modelSource: "taste" });
  });

  test("taste detection also applies outside a card", () => {
    expect(tasteLaunch({ agentType: "worker" }, "rifai la grafica della slide 3", false)).toMatchObject({ model: "opus", modelSource: "taste" });
    expect(isTasteWork("fix the retry loop")).toBe(false);
  });

  test("what counts as a Claude model", () => {
    for (const m of ["claude-opus-5[1m]", "claude-sonnet-5", "claude-haiku-4-5", "sonnet", "opus[1m]", "fable"]) expect(isClaudeModel(m)).toBe(true);
    for (const m of ["gpt-5.6-sol", "gemini-3-pro", "auto", "", null]) expect(isClaudeModel(m)).toBe(false);
  });
});

describe("mechanical roles default to sonnet only under a Claude parent", () => {
  const explore: AgentProfile = { name: "explore", description: "Sweep, no model.", model: null, effort: null, source: "user", path: "/h/explore.md" };
  const map = new Map([["explore", explore]]);

  test("an explore child of an Opus chat starts on sonnet", () => {
    const l = launch({ agentType: "explore" }, { model: "claude-opus-5", effort: "xhigh" }, map);
    expect(l).toMatchObject({ model: "sonnet", modelSource: "role" });
  });

  test("an explore child of a Codex parent keeps the parent's path, no sonnet", () => {
    const l = launch({ agentType: "explore", model: "inherit" }, { model: "gpt-5.6-sol", effort: "xhigh" }, map);
    expect(l.model).toBeNull();
    expect(l.modelSource).toBe("default");
    expect(l.modelNote).toBe("default (parent model gpt-5.6-sol is not a Claude model)");
  });

  test("an explore child of a parent with an unknown model gets the cheap default", () => {
    const l = launch({ agentType: "explore" }, { model: null, effort: null }, map);
    expect(l.model).toBe(PLAIN_SUBAGENT_MODEL);
  });
});

describe("a direct-work profile never delegates again", () => {
  test("the delegate profile gets a do-it-yourself preamble, once", () => {
    const once = withDirectWorkPreamble("sweep the logs", "delegate");
    expect(once).toContain("Do not call the `delegate` command line tool");
    expect(once.endsWith("sweep the logs")).toBe(true);
    expect(withDirectWorkPreamble(once, "delegate")).toBe(once);
  });
  test("other profiles and no profile are untouched", () => {
    expect(withDirectWorkPreamble("x", "scout")).toBe("x");
    expect(withDirectWorkPreamble("x", null)).toBe("x");
  });
});
