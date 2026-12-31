"""Harbor adapter: runs one Terminal-Bench task through jcode, headless.

`jcode run --trace` in the task's working directory, with the same model, effort
tier and model endpoint as the other arms. Everything else is jcode as shipped.

Tokens: the sum of the `token_usage` lines of the trace, one per model call.
jcode reports the uncached input apart, so Harbor's definition is
n_input_tokens = input + cache_read + cache_write. Calls made by a jcode
sub-agent are not in this trace: the trial then carries `swarm` in its metadata.

Env (host side or --ae):
  JCODE_BENCH_DIR           folder of the linux x86_64 release tarball, unpacked
  TOPICS_BENCH_BASE_URL     model endpoint as seen from inside the container
  ANTHROPIC_AUTH_TOKEN      token for that endpoint
"""
from __future__ import annotations

import asyncio
import os
import re
import shlex
from pathlib import Path

from harbor.agents.base import BaseAgent  # type: ignore[import-not-found]
from harbor.agents.capabilities import AgentCapabilities  # type: ignore[import-not-found]

ROOT = "/opt/jcode-bench"
POLL_SEC = 15
USAGE_RE = re.compile(r"token_usage input=(\d+) output=(\d+) cache_read=(\d+) cache_write=(\d+)")


def parse_trace(text: str) -> dict:
    calls = [tuple(int(v) for v in m) for m in USAGE_RE.findall(text)]
    inp, out, read, write = (sum(c[i] for c in calls) for i in range(4))
    return {
        "input": inp + read + write,
        "cache_read": read,
        "output": out,
        "calls": len(calls),
        "swarm": "tool_use_start name=swarm" in text,
    }


class JcodeAgent(BaseAgent):
    capabilities = AgentCapabilities(reasoning_effort=True)

    def __init__(self, *args, **kwargs):
        self._effort_kwarg = kwargs.pop("reasoning_effort", None) or kwargs.pop("effort", None)
        super().__init__(*args, **kwargs)

    @staticmethod
    def name() -> str:
        return "jcode"

    def version(self) -> str | None:
        return os.environ.get("JCODE_BENCH_VERSION")

    def _env(self, key: str) -> str:
        return self._extra_env.get(key) or os.environ.get(key) or ""

    async def setup(self, environment) -> None:
        # Same packages the other two arms get, or the machines differ.
        await environment.exec(
            "if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y curl nodejs npm procps;"
            " elif command -v apk >/dev/null 2>&1; then apk add --no-cache curl nodejs npm procps; fi",
            user="root",
        )
        await environment.exec(f"mkdir -p {ROOT}/bin {ROOT}/home {ROOT}/out", user="root")
        for f in sorted(Path(self._env("JCODE_BENCH_DIR")).iterdir()):
            await environment.upload_file(f, f"{ROOT}/bin/{f.name}")
        res = await environment.exec(f"chmod -R a+rwX {ROOT} && chmod +x {ROOT}/bin/*", user="root")
        if res.return_code != 0:
            raise RuntimeError(f"jcode install failed: {res.stderr or res.stdout}")

    async def run(self, instruction, environment, context) -> None:
        cwd = ((await environment.exec("pwd")).stdout or "/app").strip()
        instr = Path(self.logs_dir) / "instruction.md"
        instr.write_text(instruction)
        await environment.upload_file(instr, f"{ROOT}/instruction.md")
        model = (self.model_name or "claude-sonnet-5-5").split("/")[-1]
        base = self._env("TOPICS_BENCH_BASE_URL")
        token = self._env("ANTHROPIC_AUTH_TOKEN")
        env = " ".join(
            f"{k}={shlex.quote(v)}"
            for k, v in {
                "HOME": f"{ROOT}/home",
                "JCODE_HOME": f"{ROOT}/home/.jcode",
                "JCODE_NO_TELEMETRY": "1",
                "JCODE_ANTHROPIC_API_BASE": f"{base}/v1/messages",
                "ANTHROPIC_BASE_URL": base,
                "ANTHROPIC_AUTH_TOKEN": token,
                "ANTHROPIC_API_KEY": token,
            }.items()
        )
        effort = f"--effort {shlex.quote(self._effort_kwarg)}" if self._effort_kwarg else ""
        await environment.exec(
            f"cd {shlex.quote(cwd)} && (env {env} sh -c '{ROOT}/bin/jcode-linux-x86_64 run --no-update --trace"
            f" -p anthropic-api -m {model} {effort} \"$(cat {ROOT}/instruction.md)\" < /dev/null"
            f" > {ROOT}/out/jcode.log 2>&1; echo $? > {ROOT}/out/exit' > /dev/null 2>&1 &)"
        )
        meta: dict = {"effort": self._effort_kwarg, "model": model}
        context.metadata = meta
        log = Path(self.logs_dir) / "jcode.log"
        # Poll so that a Harbor timeout still leaves the tokens spent so far.
        while True:
            await asyncio.sleep(POLL_SEC)
            done = ((await environment.exec(f"cat {ROOT}/out/exit 2>/dev/null")).stdout or "").strip()
            try:
                await environment.download_file(f"{ROOT}/out/jcode.log", log)
            except Exception:
                continue
            usage = parse_trace(log.read_text(errors="replace"))
            context.n_input_tokens = usage["input"]
            context.n_cache_tokens = usage["cache_read"]
            context.n_output_tokens = usage["output"]
            meta.update(calls=usage["calls"], swarm=usage["swarm"])
            if done:
                meta["exit_code"] = int(done)
                if done != "0":
                    meta["error"] = log.read_text(errors="replace")[-500:]
                return
