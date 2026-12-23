"""Harbor adapter: runs one Terminal-Bench task through the Topics native engine.

Inside the task container it starts the Topics server headless (TOPICS_QUIET=1
with chat turns kept on, plain HTTP on 127.0.0.1), opens one topic rooted at the task working directory
with the requested effort, sends the instruction to POST /api/chat with the
native provider ("topics") and waits for the stream to end with `[DONE]`.

The server needs no network but the model endpoint: ANTHROPIC_BASE_URL points
at whatever the host exposes to the container, and the plan login is a
credentials file copied into the container home.

Tokens: read from GET /api/usage/sessions, summed over EVERY session of the
fresh server (the task session and any sub-agent it spawned). Same definition
Harbor applies to Claude Code: n_input_tokens = input + cache read + cache
write, n_cache_tokens = cache read, n_output_tokens = output.

Run:  harbor run -d terminal-bench@2.0 -i <task> -m anthropic/claude-sonnet-4-6 \
        -a topics_agent:TopicsNativeAgent --effort medium
Env (host side or --ae):
  TOPICS_BENCH_BUNDLE       tarball of the server repo with node_modules
  TOPICS_BENCH_BUN          path of a glibc linux-x64 bun binary
  TOPICS_BENCH_CREDENTIALS  credentials file accepted by the native engine
  TOPICS_BENCH_BASE_URL     model endpoint as seen from inside the container
  TOPICS_BENCH_EFFORT       effort tier set on the topic (low|medium|high|...)
"""
from __future__ import annotations

import asyncio
import json
import os
import shlex
from pathlib import Path

from harbor.agents.base import BaseAgent  # type: ignore[import-not-found]
from harbor.agents.capabilities import AgentCapabilities  # type: ignore[import-not-found]

PORT = 39480
ROOT = "/opt/topics-bench"
POLL_SEC = 15

# Runs inside the container with the bundled bun: no curl, no python needed.
DRIVER_JS = r"""
const [instrPath, cwd, model, effort, out, port] = process.argv.slice(2);
const B = `http://127.0.0.1:${port}`;
const fs = require("fs");
const write = (name, obj) => fs.writeFileSync(`${out}/${name}`, JSON.stringify(obj));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function usage() {
  try {
    const r = await fetch(`${B}/api/usage/sessions`);
    const d = await r.json();
    const s = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, sessions: d.sessions.length };
    for (const x of d.sessions) {
      s.input += x.inputTokens || 0; s.output += x.outputTokens || 0;
      s.cacheRead += x.cacheReadTokens || 0; s.cacheWrite += x.cacheWriteTokens || 0;
    }
    write("usage.json", s);
  } catch {}
}

async function main() {
  const t0 = Date.now();
  for (;;) {
    try { if ((await fetch(`${B}/api/usage/sessions`)).ok) break; } catch {}
    if (Date.now() - t0 > 180000) throw new Error("server not up after 180 s");
    await sleep(1000);
  }
  const topic = await (await fetch(`${B}/api/topics`, j("POST", { name: "tbench" }))).json();
  const patch = { projectPath: cwd };
  if (effort) patch.effort = effort;
  const pr = await fetch(`${B}/api/topics/${topic.id}`, j("PATCH", patch));
  if (!pr.ok) throw new Error(`topic patch ${pr.status}: ${await pr.text()}`);
  const ticker = setInterval(usage, 10000);
  const body = { sessionKey: topic.sessionKey, provider: "topics", model,
    messages: [{ role: "user", content: fs.readFileSync(instrPath, "utf8") }],
    contextMode: "full", dispatched: true };
  // The provider needs a few seconds after boot; a refusal before any frame
  // ran no tool, so it is safe to retry.
  let attempt = 0, sse = "", done = false, error = null;
  while (attempt++ < 30) {
    const r = await fetch(`${B}/api/chat`, j("POST", body));
    sse = await r.text();
    fs.writeFileSync(`${out}/chat.sse`, sse);
    done = sse.includes("data: [DONE]");
    const ran = /"type":"(tool|text|delta|content)/.test(sse);
    error = !r.ok || !sse.startsWith("data:") ? sse.slice(0, 500) : null;
    if (done || ran) break;
    await sleep(5000);
  }
  clearInterval(ticker);
  await usage();
  // The last turn frame says how the turn ended: "error" with a cause is an
  // infrastructure or provider failure, not a wrong answer.
  const ends = [...sse.matchAll(/"turn":\{"end":"([^"]*)"(?:,"cause":"([^"]*)")?/g)];
  const last = ends[ends.length - 1];
  write("done.json", { done, error, attempts: attempt, seconds: (Date.now() - t0) / 1000,
    turnEnd: last ? last[1] : null, turnCause: last && last[2] ? last[2] : null });
}
main().catch(async (e) => { await usage(); write("done.json", { done: false, error: String(e) }); });
"""


def _env(agent: "TopicsNativeAgent", key: str, default: str | None = None) -> str | None:
    return agent._extra_env.get(key) or os.environ.get(key) or default


class TopicsNativeAgent(BaseAgent):
    # Effort is applied as the topic's effort tier (PATCH /api/topics/<id>).
    capabilities = AgentCapabilities(reasoning_effort=True)

    def __init__(self, *args, **kwargs):
        # Harbor hands --effort over as a constructor kwarg; this agent has no
        # options model, so it is taken here and set on the topic.
        self._effort_kwarg = kwargs.pop("reasoning_effort", None) or kwargs.pop("effort", None)
        super().__init__(*args, **kwargs)

    @staticmethod
    def name() -> str:
        return "topics-native"

    def version(self) -> str | None:
        return os.environ.get("TOPICS_BENCH_VERSION")

    @property
    def effort(self) -> str | None:
        return self._effort_kwarg or _env(self, "TOPICS_BENCH_EFFORT")

    async def setup(self, environment) -> None:
        # Harbor's claude-code adapter installs these before its own run, and
        # they pull build tools with them: without the same step the two arms
        # work on two different machines.
        await environment.exec(
            "if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y curl nodejs npm procps;"
            " elif command -v apk >/dev/null 2>&1; then apk add --no-cache curl nodejs npm procps; fi",
            user="root",
        )
        await environment.exec(f"mkdir -p {ROOT}/bin {ROOT}/app {ROOT}/data {ROOT}/out", user="root")
        await environment.upload_file(_env(self, "TOPICS_BENCH_BUN"), f"{ROOT}/bin/bun")
        await environment.upload_file(_env(self, "TOPICS_BENCH_BUNDLE"), f"{ROOT}/app.tgz")
        drv = Path(self.logs_dir) / "topics-driver.js"
        drv.write_text(DRIVER_JS)
        await environment.upload_file(drv, f"{ROOT}/driver.js")
        res = await environment.exec(
            f"chmod +x {ROOT}/bin/bun && tar -xzf {ROOT}/app.tgz -C {ROOT}/app && rm {ROOT}/app.tgz"
            f" && chmod -R a+rwX {ROOT}",
            user="root",
        )
        if res.return_code != 0:
            raise RuntimeError(f"bundle unpack failed: {res.stderr or res.stdout}")
        home = (await environment.exec("printf %s \"$HOME\"")).stdout or "/root"
        await environment.exec(f"mkdir -p {shlex.quote(home)}/.claude")
        await environment.upload_file(
            _env(self, "TOPICS_BENCH_CREDENTIALS"), f"{home}/.claude/.credentials.json"
        )

    async def run(self, instruction, environment, context) -> None:
        cwd = ((await environment.exec("pwd")).stdout or "/app").strip()
        instr = Path(self.logs_dir) / "instruction.md"
        instr.write_text(instruction)
        await environment.upload_file(instr, f"{ROOT}/instruction.md")
        model = (self.model_name or "claude-sonnet-4-6").split("/")[-1]
        env = (
            f"PATH={ROOT}/bin:$PATH TOPICS_QUIET=1 TOPICS_QUIET_KEEP={shlex.quote('chat turns')}"
            f" BUN_PORT={PORT} PORT={PORT}"
            f" SERVER_HOST=127.0.0.1 DATA_DIR={ROOT}/data APP_DATA_DIR={ROOT}/data"
            f" ANTHROPIC_BASE_URL={shlex.quote(_env(self, 'TOPICS_BENCH_BASE_URL') or '')}"
        )
        # Output cap per API call, the native twin of CLAUDE_CODE_MAX_OUTPUT_TOKENS.
        max_out = _env(self, "TOPICS_BENCH_MAX_TOKENS")
        if max_out:
            env += f" CLAUDE_MAX_TOKENS={shlex.quote(max_out)}"
        await environment.exec(
            f"cd {ROOT}/app && (env {env} nohup bun run start > {ROOT}/out/server.log 2>&1 &)"
            f" && (cd {shlex.quote(cwd)} && env {env} nohup bun {ROOT}/driver.js {ROOT}/instruction.md"
            f" {shlex.quote(cwd)} {model} {shlex.quote(self.effort or '')} {ROOT}/out {PORT}"
            f" > {ROOT}/out/driver.log 2>&1 &)"
        )
        meta: dict = {"effort": self.effort, "model": model, "max_output_tokens": max_out}
        context.metadata = meta
        # Poll so that a Harbor timeout (task cancelled) still leaves the
        # tokens spent so far on the context.
        while True:
            await asyncio.sleep(POLL_SEC)
            r = await environment.exec(f"cat {ROOT}/out/usage.json 2>/dev/null; echo; cat {ROOT}/out/done.json 2>/dev/null")
            lines = [ln for ln in (r.stdout or "").splitlines() if ln.strip()]
            for ln in lines:
                try:
                    d = json.loads(ln)
                except ValueError:
                    continue  # a file caught mid-write: next poll reads it whole
                if "cacheRead" in d:
                    context.n_input_tokens = d["input"] + d["cacheRead"] + d["cacheWrite"]
                    context.n_cache_tokens = d["cacheRead"]
                    context.n_output_tokens = d["output"]
                    meta["sessions"] = d["sessions"]
                elif "done" in d:
                    meta.update(d)
                    context.metadata = meta
                    await self._save_logs(environment)
                    return

    async def _save_logs(self, environment) -> None:
        for name in ("server.log", "driver.log", "chat.sse"):
            try:
                await environment.download_file(f"{ROOT}/out/{name}", Path(self.logs_dir) / f"topics-{name}")
            except Exception:
                pass
