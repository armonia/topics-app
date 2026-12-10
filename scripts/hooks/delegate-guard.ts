#!/usr/bin/env bun
/**
 * Reference `post-tool` hook: a gentle reminder that mechanical work belongs to
 * a cheaper delegate agent, not to a generic sub-agent of the main model.
 * It never blocks: it only adds a note to the result of the call.
 *
 * Off by default: Topics runs nothing until `hooks.json` declares it:
 *
 *   { "hooks": [{ "event": "post-tool", "tool": "Agent|Task|spawn_agent|Workflow",
 *       "cmd": "bun run /path/to/scripts/hooks/delegate-guard.ts", "timeoutMs": 5000 }] }
 *
 * Agent/Task/spawn_agent (the native harness name): flags generic sub-agent types (none, Explore, scout, general-purpose,
 * worker, claude); judgement types (verifier, oracle, Plan...) and the delegate
 * type pass. Workflow: flags a script that spawns agents and never uses the
 * delegate type. Way out when the main model is really needed: `[claude]` in the
 * description, the prompt or the script.
 * Tunables: `DELEGATE_GUARD_TYPE` (delegate), `DELEGATE_GUARD_GENERIC` (comma list).
 */
import { existsSync, readFileSync } from "node:fs";

export interface GuardInput {
  tool_name?: string;
  tool_input?: { subagent_type?: string; agent_type?: string; description?: string; prompt?: string; script?: string; scriptPath?: string };
}

const OPT_OUT = "[claude]";

export function delegateGuardNote(input: GuardInput, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const delegate = env.DELEGATE_GUARD_TYPE || "delegate";
  const generic = (env.DELEGATE_GUARD_GENERIC || "Explore,scout,general-purpose,worker,claude").split(",").map((s) => s.trim());
  const ti = input.tool_input ?? {};
  let why: string;
  if (input.tool_name === "Agent" || input.tool_name === "Task" || input.tool_name === "spawn_agent") {
    const type = ti.subagent_type ?? ti.agent_type ?? "";
    if (type !== "" && !generic.includes(type)) return undefined;
    if (`${ti.description ?? ""} ${ti.prompt ?? ""}`.includes(OPT_OUT)) return undefined;
    why = `subagent_type ${type || "general-purpose"} is a main-model agent`;
  } else if (input.tool_name === "Workflow") {
    let script = ti.script ?? "";
    // A saved workflow called by name is read elsewhere: let it pass.
    if (!script && ti.scriptPath && existsSync(ti.scriptPath)) script = readFileSync(ti.scriptPath, "utf8");
    if (!script || !script.includes("agent(")) return undefined;
    if (script.includes(OPT_OUT) || new RegExp(`agentType:\\s*['"]${delegate}['"]`).test(script)) return undefined;
    why = "no stage of the workflow goes through the delegate";
  } else {
    return undefined;
  }
  return `delegate-guard: ${why}. For the next calls: mechanical work (reads, inventories, extractions, code to a spec) goes to a sub-agent of type "${delegate}" or, in a workflow, agent(prompt, {agentType: '${delegate}'}). The main model stays for synthesis, critique and verification. If it was really needed, next time put ${OPT_OUT} in the description or the script, with the reason.`;
}

if (import.meta.main) {
  try {
    const note = delegateGuardNote(JSON.parse(readFileSync(0, "utf8")));
    if (note) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } }));
  } catch { /* a reminder never fails a call */ }
}
