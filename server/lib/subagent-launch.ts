/**
 * What a `spawn_agent` child starts with: its model, its profile and its
 * effort, each resolved once, here, from the call, the profile and the parent
 * (SUBAGENT-08, 09, 10). The route passes the result to `createSession`, which
 * turns it into `--model`, `--agent` and `--effort` on the CLI, and answers the
 * caller with the same values, so the parent learns what really started.
 *
 * Before this, the child got no `--model` at all and ran on the CLI default
 * (opus) under every parent, sonnet chats included, and its effort skipped the
 * parent topic's override because the child was created with no topic.
 */
import type { AgentProfile } from "./agent-profiles";
import { SUBAGENT_MODELS, SUBAGENT_EFFORTS } from "../../shared/subagent-models";
import { newestClaudeId } from "../providers/native/model-catalog";

export { SUBAGENT_MODELS, SUBAGENT_EFFORTS };

/** Where the model came from: the call, the board task floor, the profile, the role default, the parent (`inherit`), or nowhere (CLI default). */
export type ModelSource = "call" | "taste" | "task" | "profile" | "parent" | "default" | "role" | "plain";

/**
 * Mechanical roles (sweeps, search, bulk reading): without an explicit model
 * they start on the cheap model instead of inheriting the parent's (a scout
 * child of an Opus chat stayed on Opus). oracle, verifier and judgement work
 * are not listed and keep inherit.
 */
export const MECHANICAL_AGENT_TYPES = ["scout", "explore", "explorer", "research", "researcher", "reader", "search"] as const;
export const MECHANICAL_DEFAULT_MODEL = "sonnet";
export function isMechanicalAgentType(agentType: string | null | undefined): boolean {
  return (MECHANICAL_AGENT_TYPES as readonly string[]).includes((agentType ?? "").trim().toLowerCase());
}
/**
 * The profile whose whole job is to be the hand a parent delegates TO. Run as
 * a child it used to hand the work to the `delegate` command line tool again,
 * which queued behind the machine's load and timed out: two hops for one job.
 */
export const DIRECT_WORK_AGENT_TYPES = ["delegate"] as const;
const DIRECT_WORK_PREAMBLE =
  "You ARE the delegate: do this work yourself, directly, with your own tools. Do not call the `delegate` command line tool and do not spawn or hand the work to any other agent: that is a second hop for one job and it times out under load.\n\n";

/** The prompt a child really starts with: a direct-work profile is told not to delegate again. */
export function withDirectWorkPreamble(prompt: string, agentType: string | null | undefined): string {
  const type = (agentType ?? "").trim().toLowerCase();
  if (!(DIRECT_WORK_AGENT_TYPES as readonly string[]).includes(type)) return prompt;
  return prompt.startsWith(DIRECT_WORK_PREAMBLE) ? prompt : DIRECT_WORK_PREAMBLE + prompt;
}
export type EffortSource = "call" | "profile" | "parent";

export interface SubagentLaunch {
  /** Passed as `--model`; null leaves the CLI default. */
  model: string | null;
  modelSource: ModelSource;
  /** Why there is no `--model`, in the words the spawn answer carries. */
  modelNote?: string;
  /** Passed as `--agent`. */
  agent: string | null;
  /** Passed as `--effort`; null leaves the CLI's own. */
  effort: string | null;
  effortSource: EffortSource;
  /** The CLI flags, in the order `createSession` appends them. */
  args: string[];
}

/**
 * A model the child, which is always a Claude CLI, can honour: a full Claude id
 * (`claude-sonnet-5-5[1m]`) or one of the CLI's aliases. A GPT or Gemini
 * parent, or an `auto` nobody resolved, has nothing to hand down.
 */
export function isClaudeModel(model: string | null | undefined): boolean {
  const m = (model ?? "").trim().toLowerCase();
  return /^claude-[a-z0-9.-]+(\[1m\])?$/.test(m) || /^(sonnet|opus|haiku|fable)(\[1m\])?$/.test(m);
}

/** The flags of a resolved launch. Shared with `createSession`, which rebuilds them on a resume. */
export function launchArgs(l: { model: string | null; agent: string | null; effort: string | null }): string[] {
  const args: string[] = [];
  if (l.model) args.push("--model", l.model);
  if (l.agent) args.push("--agent", l.agent);
  if (l.effort) args.push("--effort", l.effort);
  return args;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Taste work: what a person looks at and judges (graphics, layout, copy,
 * a logo, a slide). It never runs below Opus, whatever the profile says.
 * Matched on the prompt of any sub-agent, inside a board task or in a chat.
 */
const TASTE_WORK = /\b(grafic\w*|design\w*|layout|logo|slide|mockup|wireframe|stile|stilistic\w*|tipograf\w*|palette|colori|visual\w*|illustrazion\w*|redesign|restyl\w*|graphics?|typograph\w*|styling|copywriting|landing page|user interface|interfaccia utente|customer[- ]facing|newsletter)\b/i;

/**
 * Outside a board card, one word is not enough: "layout migration",
 * "newsletter cron job" or "designated owners" are mechanical. A chat prompt is
 * taste work only when it carries at least two different clues.
 */
export function isTasteWork(prompt: string | null | undefined, opts: { strict?: boolean } = {}): boolean {
  if (typeof prompt !== "string") return false;
  if (!opts.strict) return TASTE_WORK.test(prompt);
  const hits = new Set((prompt.match(new RegExp(TASTE_WORK.source, "gi")) ?? []).map((w) => w.toLowerCase()));
  return hits.size >= 2;
}

export function resolveSubagentLaunch(input: {
  /** The sub-agent's opening prompt; a taste task is pinned to Opus. */
  prompt?: string | null;
  call: { model?: unknown; agentType?: unknown; effort?: unknown };
  profiles: ReadonlyMap<string, AgentProfile>;
  parent: {
    /** The parent's model as stored (`topics.model`) or read (its transcript); null when unknown. */
    model: string | null;
    /** The effort the parent's topic resolves to: its override, then Settings, env and `xhigh`. */
    effort: string | null;
    /**
     * True when the parent is a board task's own session (or one of its
     * children) — a mechanical workflow stage, not a human-watched chat.
     * Resolved by the route from `boardTaskForSession`. Missing (e.g. a test
     * that does not care) reads as false, the human-watched default.
     */
    belongsToTask?: boolean;
  };
  /**
   * The installation's floor for a sub-agent spawned inside a board task
   * (Settings → `resolveTaskSubagentModel`). Applies only when `parent.
   * belongsToTask` is true, and only below an explicit `call.model`: a
   * profile that would otherwise pick something else (the "worker"
   * convention's Sonnet, say) is overridden, because a card's own work is not
   * the human-watched chat that convention was written for. Null/undefined =
   * never configured = the profile decides as before.
   */
  taskSubagentModel?: string | null;
}): { ok: true; launch: SubagentLaunch } | { ok: false; error: string } {
  const { call, profiles, parent } = input;

  const callModel = str(call.model);
  if (callModel && !(SUBAGENT_MODELS as readonly string[]).includes(callModel)) {
    return { ok: false, error: `unknown model "${callModel}": use one of ${SUBAGENT_MODELS.join(", ")}` };
  }
  const callEffort = str(call.effort);
  if (callEffort && !(SUBAGENT_EFFORTS as readonly string[]).includes(callEffort)) {
    return { ok: false, error: `unknown effort "${callEffort}": use one of ${SUBAGENT_EFFORTS.join(", ")}` };
  }
  const agentType = str(call.agentType);
  const profile = agentType ? profiles.get(agentType) : undefined;
  if (agentType && !profile) {
    const known = [...profiles.keys()].sort();
    return {
      ok: false,
      error: `unknown agent_type "${agentType}": ${known.length ? `use one of ${known.join(", ")}` : "no profile is installed in ~/.claude/agents or the project's .claude/agents"}`,
    };
  }

  // The model: the call, then the profile, then the parent (choice 1, `inherit`).
  let model: string | null = null;
  let modelSource: ModelSource = "default";
  let modelNote: string | undefined;
  // The "worker" convention (docs/archive/subagent-model-policy.md) names
  // Sonnet for a workflow's mechanical stages. Taken from the user's own
  // `~/.claude/agents/worker.md` it also fires outside any workflow, in a
  // human-watched project chat (SUBAGENT-worker-chat). That ran a logo or a
  // slide a person looks at on the cheap model meant for sweeps. A project
  // that opts in explicitly, with its own `.claude/agents/worker.md`, is left
  // alone: that choice is deliberate, not the user's catch-all default.
  const workerSonnetOutsideWorkflow =
    profile?.name === "worker" && profile.source === "user" && !parent.belongsToTask;
  const profileModel = profile?.model && profile.model !== "inherit" && !workerSonnetOutsideWorkflow ? profile.model : null;
  // Rule zero for a board task: a configured floor overrides whatever the
  // profile would otherwise pick, because the profile's choice (the "worker"
  // convention's Sonnet, say) is tuned for a human-watched chat, not for the
  // work a card hands a sub-agent. An explicit call model still wins over it.
  const configuredTaskModel = str(input.taskSubagentModel);
  const taskModel = parent.belongsToTask && configuredTaskModel && configuredTaskModel !== "inherit" ? configuredTaskModel : null;
  const taste = isTasteWork(input.prompt, { strict: !parent.belongsToTask });
  if (callModel && callModel !== "inherit") {
    model = callModel;
    modelSource = "call";
  } else if (!callModel && taskModel) {
    model = taskModel;
    modelSource = "task";
  } else if (!callModel && profileModel) {
    model = profileModel;
    modelSource = "profile";
  } else if ((!callModel || callModel === "inherit") && !agentType && isClaudeModel(parent.model)) {
    // A bare spawn (no model, no profile) used to inherit the parent's model,
    // so an Opus parent fanned out Opus children. Cheap by default: Opus only
    // when asked for in words (model "opus", or a profile that names it), never
    // the [1m] variant. An explicit "inherit" without a profile counts as the
    // default too: models pass the enum value out of habit, not as a choice.
    // Taste work is lifted back to Opus below, whatever got us here.
    // The concrete id, not the CLI alias: price and context window are read from it.
    // The newest Sonnet served (live list, `CLAUDE_NEWEST` as the floor).
    model = newestClaudeId("sonnet");
    modelSource = "plain";
  } else if (isMechanicalAgentType(agentType) && isClaudeModel(parent.model)) {
    // An explicit "inherit" on a mechanical role counts as the default: models
    // pass the enum value out of habit, not as a choice. Only under a Claude
    // parent: a Codex or other-provider parent keeps the inherit path below.
    model = MECHANICAL_DEFAULT_MODEL;
    modelSource = "role";
  } else if (parent.model && isClaudeModel(parent.model)) {
    // A profile that names no model follows the parent, but never onto the
    // long-window Opus: that variant is the costliest read of cache there is.
    model = /opus/i.test(parent.model) ? parent.model.replace(/\[1m\]$/i, "") : parent.model;
    modelSource = "parent";
  } else if (!parent.model) {
    // A parent whose model is not recorded (a chat on the engine's own default)
    // must not hand its child that default, which can be Opus: cheap instead.
    model = newestClaudeId("sonnet");
    modelSource = "plain";
  } else {
    modelNote = parent.model
      ? `default (parent model ${parent.model} is not a Claude model)`
      : "default (the parent's model is not known)";
  }

  // Taste work never runs below Opus: lift only the cheaper tiers (and an
  // unknown model), by alias or full id, so a higher pick such as `fable` is left alone.
  if (taste && (!model || /sonnet|haiku/i.test(model))) {
    model = "opus";
    modelSource = "taste";
    modelNote = undefined;
  }

  // The effort: the call, then the profile, then the parent's topic chain.
  const profileEffort = profile?.effort && (SUBAGENT_EFFORTS as readonly string[]).includes(profile.effort) ? profile.effort : null;
  let effort: string | null;
  let effortSource: EffortSource;
  if (callEffort) {
    effort = callEffort;
    effortSource = "call";
  } else if (profileEffort) {
    effort = profileEffort;
    effortSource = "profile";
  } else {
    effort = parent.effort;
    effortSource = "parent";
  }

  const agent = profile ? profile.name : null;
  return {
    ok: true,
    launch: {
      model, modelSource, ...(modelNote ? { modelNote } : {}),
      agent, effort, effortSource,
      args: launchArgs({ model, agent, effort }),
    },
  };
}
