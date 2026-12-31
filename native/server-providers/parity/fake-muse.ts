/**
 * A fake `muse exec --json` for the parity turns: a real process, so the spawn,
 * the env, the prompt file, the line framing and a death mid-turn are all
 * exercised. The prompt drives it: `TOOL`, `STUCKTOOL`, `SLOW`, `CRASH`,
 * `FAIL`, `NOTERMINAL`, and `MCP` echoes the bridge of the staged settings.
 * What it prints is part of the recorded answers in `muse.cases.json`.
 */
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1]! : null;
};
const sessionId = flag("--session-id") ?? "no-sid";
const promptFile = flag("--prompt-file");
const prompt = promptFile ? readFileSync(promptFile, "utf8") : "";

const run = { command_id: "cmd-fake-1", run_stream: { kind: "run", id: "cmd-fake-1" } };
let seq = 0;
const emit = (payload_type: string, payload: object) => {
  seq += 1;
  process.stdout.write(`${JSON.stringify({ schema_version: 1, id: `fake-${seq}`, sequence: seq, payload_type, payload })}\n`);
};
const task = (type: string, id: string, event: object) => emit(`task.lifecycle.${type}`, { task_id: id, event: { task_id: id, kind: type, ...event } });
const delta = (text: string) => emit("run.output.delta", { ...run, text });
const forever = () => new Promise(() => {});

emit("runtime.command.accepted", { command_id: run.command_id });
emit("run.model.configured", { ...run, model_id: "muse-spark-1.3-contributor" });

let mcp = "";
if (prompt.includes("MCP")) {
  let bridge = "none";
  try {
    const topics = JSON.parse(readFileSync(`${process.env.XDG_CONFIG_HOME}/muse/settings.json`, "utf8")).mcpServers?.topics;
    if (topics) bridge = `${topics.transport}:${(topics.args as string[]).find((a) => a.startsWith("--session-key=")) ?? "?"}`;
  } catch { /* no staged config */ }
  mcp = ` mcp=${bridge}`;
}
const tag = `[sid=${sessionId} history=${prompt.includes("## Current message") ? "yes" : "no"}${mcp}]`;

if (prompt.includes("TOOL")) {
  task("proposed", "task-fake-read", { task_kind: "tool.read_file" });
  task("side_effect_intent", "task-fake-read", { operation: "tool:read_file", idempotency_key: "tool:call_fake1" });
  task("started", "task-fake-read", {});
  task("output", "task-fake-read", { chunk: "fake file contents" });
  task("completed", "task-fake-read", {});
  emit("tool.result", { ...run, call_id: "call_fake1", text: "fake file contents", correlation_facts: { tool_name: "read_file", outcome: "success" } });
}
if (prompt.includes("STUCKTOOL")) {
  // A tool call that starts and never ends: what the per-step cap is for.
  task("proposed", "task-stuck", { task_kind: "tool.bash" });
  task("started", "task-stuck", {});
  await forever();
}
if (prompt.includes("SLOW")) {
  // Says it is inside the slow turn, so the test aborts a turn that is alive.
  delta("slow:started");
  await forever();
}
if (prompt.includes("CRASH")) {
  process.stderr.write("fake-muse: boom token sk-secret path /etc/passwd\n");
  process.exit(3);
}
if (prompt.includes("FAIL")) {
  emit("run.terminal.failed", { ...run, terminal: "failed", text: "", reason: "fake model exploded" });
  process.exit(1);
}
if (!prompt.includes("NOTERMINAL")) {
  const head = `echo ${tag} `;
  const tail = prompt.slice(0, 40);
  delta(head);
  delta(tail);
  emit("run.terminal.completed", { ...run, terminal: "completed", text: head + tail, reason: null });
}
process.exit(0);
