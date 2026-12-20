"""Harbor adapter: runs one Terminal-Bench task through the Topics native engine.

Inside the task container it starts the Topics server headless with
TOPICS_QUIET=1, opens one topic rooted at the task cwd, sends the instruction
to POST /api/chat with the native provider and waits for the stream to end.

Not exercised against a live Harbor yet: see README.md in this folder.

Run:  harbor run -d terminal-bench@4.1.0 \
        --agent-import-path bench.terminal-bench.topics_agent:TopicsNativeAgent
Env:  TOPICS_BENCH_BUNDLE  tarball of the built server (bun run build:client + repo)
      TOPICS_BENCH_MODEL   default claude-sonnet-4-6
      TOPICS_BENCH_TOKEN_DIR  dir with the plan login, copied into the container home
"""
from __future__ import annotations

import json
import os
import shlex

from harbor.agents.base import BaseAgent  # type: ignore[import-not-found]

PORT = 39480
MODEL = os.environ.get("TOPICS_BENCH_MODEL", "claude-sonnet-4-6")


class TopicsNativeAgent(BaseAgent):
    @staticmethod
    def name() -> str:
        return "topics-native"

    def version(self) -> str | None:
        return os.environ.get("TOPICS_BENCH_VERSION")

    async def setup(self, environment) -> None:
        bundle = os.environ["TOPICS_BENCH_BUNDLE"]
        await environment.upload_file(bundle, "/opt/topics.tgz")
        await environment.exec(
            "mkdir -p /opt/topics && tar -xzf /opt/topics.tgz -C /opt/topics"
            " && (command -v bun >/dev/null || curl -fsSL https://bun.sh/install | bash)"
        )
        token_dir = os.environ.get("TOPICS_BENCH_TOKEN_DIR")
        if token_dir:
            await environment.upload_dir(token_dir, "/root/.jcode")

    async def run(self, instruction, environment, context) -> None:
        driver = f"""
set -e
export TOPICS_QUIET=1 BUN_PORT={PORT} APP_DATA_DIR=/tmp/topics-data PATH=$HOME/.bun/bin:$PATH
cd /opt/topics && (bun run start >/tmp/topics.log 2>&1 &)
for i in $(seq 1 60); do curl -ksf https://127.0.0.1:{PORT}/api/providers/snapshot >/dev/null && break; sleep 1; done
TOPIC=$(curl -ks -XPOST https://127.0.0.1:{PORT}/api/topics -H 'content-type: application/json' \
  -d '{{"name":"tbench"}}' | sed -E 's/.*"id":"?([^",}}]+).*/\\1/')
curl -ksN -XPOST https://127.0.0.1:{PORT}/api/chat -H 'content-type: application/json' \
  -d "$(printf '%s' "$BODY")" > /tmp/topics-chat.sse
"""
        body = json.dumps({"provider": "native", "model": MODEL, "message": instruction,
                           "projectPath": os.getcwd()})
        res = await environment.exec(f"BODY={shlex.quote(body)} bash -c {shlex.quote(driver)}")
        # Token usage is read from the final usage frame of the stream.
        out = await environment.exec(
            "grep -o '\"input_tokens\":[0-9]*\\|\"output_tokens\":[0-9]*' /tmp/topics-chat.sse | tail -2"
        )
        tokens = {"input": 0, "output": 0}
        for line in (getattr(out, "stdout", "") or "").splitlines():
            key, _, val = line.partition(":")
            tokens["input" if "input" in key else "output"] = int(val or 0)
        context.n_input_tokens = tokens["input"]
        context.n_output_tokens = tokens["output"]
        _ = res
