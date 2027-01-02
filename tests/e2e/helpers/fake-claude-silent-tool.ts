#!/usr/bin/env bun
/**
 * A FAKE CLI WHOSE TOOL PRINTS NOTHING FOR A WHILE.
 *
 * "silent N" starts a turn that says one line, starts a Bash, and then emits
 * nothing for N seconds (a long build, a wait on a Monitor), then gets its tool
 * result and ends with "SILENT-TOOL-DONE". The process stays alive the whole
 * time, which is what the stale-stream sweep asks. "silent N after M" waits M
 * seconds before that first line, so a read taken at the start of the turn is
 * sure not to hold it yet.
 *
 * "pulse A B" is the same turn in two silences: a Bash quiet for A seconds,
 * then one line ("PULSE-TEXT"), B more seconds of nothing, a second Bash
 * ("echo relit"), and "PULSE-DONE". "die N" starts a silent Bash and, N
 * seconds later, exits with code 3 while it is still open: a turn cut under a
 * running tool. "... until <path>" ends a silence as soon as the test creates
 * that file, with the seconds as the cap ("pulse" reads `<path>.1` for the
 * first silence and `<path>.2` for the second). "scene N" is the turn of the 17/12 report: two
 * Shells (one ok, one failed), then a third with a long command that stays
 * silent for N seconds while tokens and cost tick every second ("scene N every M":
 * every M ms). Any other
 * message gets a plain answer.
 */

import { existsSync } from "node:fs";

const SESSION_ID = "00000000-0000-4000-8000-000000000003";
let working: ReturnType<typeof setTimeout> | null = null;

function out(o: unknown): void {
  process.stdout.write(JSON.stringify(o) + "\n");
}

function assistant(content: unknown[]): void {
  out({ type: "assistant", session_id: SESSION_ID, message: { role: "assistant", content, model: "claude-finto" } });
}

/** Runs `fn` after `seconds`, or as soon as the `release` file exists. */
function after(seconds: number, release: string | undefined, fn: () => void): void {
  const deadline = Date.now() + seconds * 1000;
  const step = () => {
    if (Date.now() >= deadline || (release && existsSync(release))) return fn();
    working = setTimeout(step, 100);
  };
  working = setTimeout(step, release ? 100 : seconds * 1000);
}

function finish(text: string): void {
  assistant([{ type: "text", text }]);
  out({ type: "result", subtype: "success", is_error: false, num_turns: 1, stop_reason: "end_turn", session_id: SESSION_ID, result: text, duration_ms: 90, total_cost_usd: 0 });
}

function startSilentTool(seconds: number, afterSeconds = 0, live = false, release?: string): void {
  out({ type: "system", subtype: "init", session_id: SESSION_ID, model: "claude-finto", tools: [], fast_mode_state: "off" });
  const speak = () => {
    assistant([{ type: "text", text: "Starting a silent tool." }]);
    assistant([{ type: "tool_use", id: "toolu_silent", name: "Bash", input: { command: `sleep ${seconds}` } }]);
    // "live": a model call every second, so tokens and cost tick under the open tool like a real long turn.
    let ticks = 0;
    const meter = live
      ? setInterval(() => {
          ticks++;
          out({ type: "assistant", session_id: SESSION_ID, message: { id: `msg_tick_${ticks}`, role: "assistant", model: "claude-finto", content: [], usage: { input_tokens: 1000 * ticks, output_tokens: 37 * ticks, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 } } });
        }, 1000)
      : null;
    after(seconds, release, () => {
      working = null;
      if (meter) clearInterval(meter);
      out({ type: "user", session_id: SESSION_ID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_silent", content: "" }] } });
      finish("SILENT-TOOL-DONE");
    });
  };
  if (afterSeconds > 0) working = setTimeout(speak, afterSeconds * 1000);
  else speak();
}

const LONG_COMMAND = "cd /tmp && F=/tmp/media/vortex-cloud-1512/rays2-vs-series.png; W=$(sips -g pixelWidth $F | awk '/pixelW/{print $2}'); H=$(sips -g pixelHeight $F | awk '/pixelH/{print $2}'); echo $W $H; ffmpeg -v error -y -i $F -vf \"crop=iw/5:ih/2:3*iw/5:0\" /tmp/s1.png && sips -Z 900 /tmp/s1.png >/dev/null && echo ok";

function startScene(seconds: number, everyMs = 1000): void {
  out({ type: "system", subtype: "init", session_id: SESSION_ID, model: "claude-opus-4-5", tools: [], fast_mode_state: "off" });
  let calls = 0;
  const say = (content: unknown[], usage?: unknown) => out({ type: "assistant", session_id: SESSION_ID, message: { id: `msg_scene_${++calls}`, role: "assistant", content, model: "claude-opus-4-5", ...(usage ? { usage } : {}) } });
  const result = (id: string, content: string, isError = false) => out({ type: "user", session_id: SESSION_ID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
  say([{ type: "text", text: "I will crop the first panel, then go back to the last frames of the board." }]);
  say([{ type: "tool_use", id: "toolu_scene_1", name: "Bash", input: { command: "ls /tmp/media/vortex-cloud-1512" } }]);
  result("toolu_scene_1", "rays2-vs-series.png");
  say([{ type: "tool_use", id: "toolu_scene_2", name: "Bash", input: { command: "sips -g pixelWidth /tmp/missing.png" } }]);
  result("toolu_scene_2", "Error: file not found", true);
  say([{ type: "tool_use", id: "toolu_silent", name: "Bash", input: { command: LONG_COMMAND } }]);
  let ticks = 0;
  const meter = setInterval(() => {
    ticks++;
    say([], { input_tokens: 937, output_tokens: 37, cache_read_input_tokens: 170_000 + 1_311 * ticks, cache_creation_input_tokens: 0 });
  }, everyMs);
  working = setTimeout(() => {
    working = null;
    clearInterval(meter);
    result("toolu_silent", "ok");
    finish("SCENE-DONE");
  }, seconds * 1000);
}

function startPulse(a: number, b: number, release?: string): void {
  out({ type: "system", subtype: "init", session_id: SESSION_ID, model: "claude-finto", tools: [], fast_mode_state: "off" });
  assistant([{ type: "tool_use", id: "toolu_quiet", name: "Bash", input: { command: `sleep ${a}` } }]);
  after(a, release && `${release}.1`, () => {
    out({ type: "user", session_id: SESSION_ID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_quiet", content: "" }] } });
    assistant([{ type: "text", text: "PULSE-TEXT" }]);
    after(b, release && `${release}.2`, () => {
      assistant([{ type: "tool_use", id: "toolu_relit", name: "Bash", input: { command: "echo relit" } }]);
      working = setTimeout(() => {
        working = null;
        out({ type: "user", session_id: SESSION_ID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_relit", content: "relit" }] } });
        finish("PULSE-DONE");
      }, 3_000);
    });
  });
}

function startDyingTool(seconds: number): void {
  out({ type: "system", subtype: "init", session_id: SESSION_ID, model: "claude-finto", tools: [], fast_mode_state: "off" });
  assistant([{ type: "tool_use", id: "toolu_dying", name: "Bash", input: { command: "sleep 60" } }]);
  working = setTimeout(() => process.exit(3), seconds * 1000);
}

process.on("SIGINT", () => {
  if (working) clearTimeout(working);
  setTimeout(() => process.exit(0), 400);
});

function textOf(line: string): string | null {
  try {
    const c = (JSON.parse(line) as { message?: { content?: unknown } })?.message?.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c.map((b) => {
        const block = b as { type?: string; text?: string } | null;
        return block?.type === "text" ? block.text ?? "" : "";
      }).join("");
    }
  } catch { /* not JSON: ignored */ }
  return null;
}

let pending = "";
process.stdin.on("data", (chunk: Buffer) => {
  pending += chunk.toString();
  let nl: number;
  while ((nl = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    const text = line ? textOf(line) : null;
    if (text === null) continue;
    const release = / until (\S+)/.exec(text)?.[1];
    const silent = /silent (\d+)(?: after (\d+))?(?: (live))?/.exec(text);
    const pulse = /pulse (\d+) (\d+)/.exec(text);
    const die = /die (\d+)/.exec(text);
    const scene = /scene (\d+)(?: every (\d+))?/.exec(text);
    if (silent) startSilentTool(Number(silent[1]), Number(silent[2] ?? 0), silent[3] === "live", release);
    else if (pulse) startPulse(Number(pulse[1]), Number(pulse[2]), release);
    else if (die) startDyingTool(Number(die[1]));
    else if (scene) startScene(Number(scene[1]), scene[2] ? Number(scene[2]) : undefined);
    else {
      out({ type: "system", subtype: "init", session_id: SESSION_ID, model: "claude-finto", tools: [], fast_mode_state: "off" });
      finish(`got: ${text.slice(0, 200)}`);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
