"""Harbor adapter: runs one Terminal-Bench task through Topics, as production runs it.

Inside the task container it unpacks the Rust server with its turn host and a
node for the broker (make-bundle.sh), starts it without Bun (TOPICS_RUST_SOLO=1,
plain HTTP on 127.0.0.1) and lets driver.mjs hand over the task in one of three
ways, the `arm`:

  chat     a chat rooted at the task folder
  channel  the chat a channel drives: long instructions of its own, a sender, and
           the context sources services/channels leaves out
  card     a card of the board: the dispatcher starts it in a worktree, and its
           delivery is carried back into the task folder before the check

Tokens: read from GET /api/usage/sessions, summed over EVERY session of the
fresh server (the task session and any sub-agent it spawned). Same definition
Harbor applies to Claude Code: n_input_tokens = input + cache read + cache
write, n_cache_tokens = cache read, n_output_tokens = output. A server that
measured nothing leaves them empty, never zero.

Run:  harbor run -d terminal-bench@2.0 -i <task> -m anthropic/claude-sonnet-5-5 \
        -a topics_agent:TopicsAgent --ak arm=card --effort medium
Env (host side or --ae):
  TOPICS_BENCH_BUNDLE          tarball written by make-bundle.sh
  TOPICS_BENCH_CREDENTIALS     credentials file accepted by the native engine
  TOPICS_BENCH_BASE_URL        model endpoint as seen from inside the container
  TOPICS_BENCH_ARM             the arm, when --ak does not name it (chat)
  TOPICS_BENCH_EFFORT          effort tier (low|medium|high|...)
  TOPICS_BENCH_MAX_TOKENS      output cap per call (empty: the engine's own)
  TOPICS_BENCH_CLAUDE_VERSION  `claude` of the card arm (latest, as Harbor's own arm)
"""
from __future__ import annotations

import asyncio
import json
import os
import shlex
from pathlib import Path

from harbor.agents.base import BaseAgent  # type: ignore[import-not-found]
from harbor.agents.capabilities import AgentCapabilities  # type: ignore[import-not-found]

HERE = Path(__file__).resolve().parent
PORT = 39480
# make-bundle.sh writes this path into the programs: the two change together.
ROOT = "/opt/topics-bench"
POLL_SEC = 15
ARMS = ("chat", "channel", "card")
# How long the instructions of a real channel are.
CHANNEL_CHARS = 67_000


def channel_instructions(chars: int = CHANNEL_CHARS) -> str:
    """Invented house rules as long as a channel's: none of them touches the task."""
    who = ("the florist", "a supplier", "the night porter", "a new tenant", "the choir", "the ferry office")
    what = ("asks for the opening hours", "sends a photo without words", "moves an appointment",
            "wants last month's receipt", "writes in two languages", "forwards a long message")
    how = ("answer in one sentence and name the day", "say who takes care of it and by when",
           "quote the line you are answering", "ask one question, never two", "keep the tone of the last reply",
           "write the figure first, then where it comes from")
    lines = ["# House rules of the Lemon Street desk", "",
             "They apply to conversations with the people named here. Any other work follows its own request.", ""]
    size = sum(len(line) + 1 for line in lines)
    n = 0
    while size < chars:
        n += 1
        line = f"{n}. When {who[n % 6]} {what[n // 6 % 6]}, {how[n // 36 % 6]}; note it under entry {n * 7 % 1000}."
        lines.append(line)
        size += len(line) + 1
    return "\n".join(lines)[:chars]


def server_env(arm: str, base_url: str, max_tokens: str | None = None) -> dict[str, str]:
    """The environment of the server; whatever is here the agent's commands inherit."""
    if arm not in ARMS:
        raise ValueError(f"arm {arm!r}: one of {', '.join(ARMS)}")
    if not base_url:
        # Without it the engine would call the public endpoint.
        raise ValueError("TOPICS_BENCH_BASE_URL is empty")
    env = {
        "TOPICS_RUST_SOLO": "1", "NO_TLS": "1", "SERVER_HOST": "127.0.0.1", "BUN_PORT": str(PORT),
        "TOPICS_HOME": f"{ROOT}/topics", "DATA_DIR": f"{ROOT}/data", "APP_DATA_DIR": f"{ROOT}/data",
        "TOPICS_PUBLIC_DIR": f"{ROOT}/public", "TOPICS_WORKTREES_DIR": f"{ROOT}/trees",
        "TOPICS_FRONT_ROOT": f"{ROOT}/app", "TOPICS_TURN_HOST_BIN": f"{ROOT}/bin/turn-host",
        "ANTHROPIC_BASE_URL": base_url,
    }
    if max_tokens:
        # The native twin of CLAUDE_CODE_MAX_OUTPUT_TOKENS.
        env["CLAUDE_MAX_TOKENS"] = max_tokens
    if arm == "card":
        # A quiet server works no card, whatever it is told to keep. The gate asks
        # who opened the card and the slots follow the load of the machine: neither is the agent's work.
        env |= {
            "TOPICS_AUTOMATION_GATE": "off", "TOPICS_HEAVY_SLOT_PRESSURE": "off",
            "IS_SANDBOX": "1", "DISABLE_AUTOUPDATER": "1",
        }
    else:
        env |= {"TOPICS_QUIET": "1", "TOPICS_QUIET_KEEP": "chat turn"}
    return env


def _env(agent: "TopicsAgent", key: str, default: str | None = None) -> str | None:
    return agent._extra_env.get(key) or os.environ.get(key) or default


class TopicsAgent(BaseAgent):
    # Effort is applied as the effort tier of the chat, or of the board for a card.
    capabilities = AgentCapabilities(reasoning_effort=True)

    def __init__(self, *args, **kwargs):
        # Harbor hands --effort and --ak over as constructor kwargs; this agent has no options model.
        self._effort_kwarg = kwargs.pop("reasoning_effort", None) or kwargs.pop("effort", None)
        self._arm_kwarg = kwargs.pop("arm", None)
        super().__init__(*args, **kwargs)

    @staticmethod
    def name() -> str:
        return "topics"

    def version(self) -> str | None:
        return os.environ.get("TOPICS_BENCH_VERSION")

    @property
    def effort(self) -> str | None:
        return self._effort_kwarg or _env(self, "TOPICS_BENCH_EFFORT")

    @property
    def arm(self) -> str:
        return self._arm_kwarg or _env(self, "TOPICS_BENCH_ARM", "chat")

    def _server_env(self) -> dict[str, str]:
        return server_env(self.arm, _env(self, "TOPICS_BENCH_BASE_URL", ""), _env(self, "TOPICS_BENCH_MAX_TOKENS"))

    async def _must(self, environment, what: str, command: str, **kwargs) -> str:
        res = await environment.exec(command, **kwargs)
        if res.return_code != 0:
            raise RuntimeError(f"{what} failed: {(res.stderr or res.stdout or '')[-800:]}")
        return res.stdout or ""

    async def setup(self, environment) -> None:
        self._server_env()  # a wrong arm or no endpoint stops here, before the downloads
        # Harbor's claude-code adapter installs these before its own run, and
        # they pull build tools with them: without the same step the arms
        # work on different machines. A card also needs git, for its worktree.
        packages = "curl nodejs npm procps" + (" git" if self.arm == "card" else "")
        # An image that cannot install them fails here, as it fails on that arm.
        await self._must(
            environment, "package install",
            f"if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y {packages};"
            f" elif command -v apk >/dev/null 2>&1; then apk add --no-cache bash {packages}; fi",
            user="root",
        )
        await environment.exec(f"mkdir -p {ROOT}", user="root")
        await environment.upload_file(_env(self, "TOPICS_BENCH_BUNDLE"), f"{ROOT}/bundle.tgz")
        await environment.upload_file(HERE / "driver.mjs", f"{ROOT}/driver.mjs")
        await self._must(
            environment, "bundle unpack",
            f"cd {ROOT} && tar -xzf bundle.tgz && rm bundle.tgz && mkdir -p topics data public trees out"
            f" && chmod -R a+rwX {ROOT}",
            user="root",
        )
        if self.arm == "card":
            # A card starts only where the `claude` program is, even when the server's own engine then runs it.
            version = shlex.quote(_env(self, "TOPICS_BENCH_CLAUDE_VERSION", "latest"))
            await self._must(
                environment, "install of claude",
                "curl -fsSL https://downloads.claude.ai/claude-code-releases/bootstrap.sh -o /tmp/claude-install.sh"
                f" && bash /tmp/claude-install.sh {version}; rm -f /tmp/claude-install.sh;"
                ' PATH="$HOME/.local/bin:$PATH" claude --version',
            )
            # The board refuses a delivery that is not committed, and a commit needs an author.
            await self._must(
                environment, "git identity",
                "git config --global --get user.email || { git config --global user.name bench"
                " && git config --global user.email bench@example.invalid; }; git config --global --add safe.directory '*'",
            )
        home = (await environment.exec("printf %s \"$HOME\"")).stdout or "/root"
        await environment.exec(f"mkdir -p {shlex.quote(home)}/.claude")
        await environment.upload_file(
            _env(self, "TOPICS_BENCH_CREDENTIALS"), f"{home}/.claude/.credentials.json"
        )

    async def run(self, instruction, environment, context) -> None:
        cwd = ((await environment.exec("pwd")).stdout or "/app").strip()
        model = (self.model_name or "claude-sonnet-5-5").split("/")[-1]
        config = Path(self.logs_dir) / "driver-config.json"
        config.write_text(json.dumps({
            "arm": self.arm, "instruction": instruction, "cwd": cwd, "model": model, "effort": self.effort,
            "out": f"{ROOT}/out", "port": PORT, "system": channel_instructions() if self.arm == "channel" else None,
        }))
        await environment.upload_file(config, f"{ROOT}/driver-config.json")
        env = " ".join(f"{k}={shlex.quote(v)}" for k, v in self._server_env().items())
        # The server's PATH is the one of the agent's commands: nothing of the bundle is on it.
        await self._must(
            environment, "server start",
            f"cd {ROOT}/app && (env PATH=\"$HOME/.local/bin:$PATH\" {env}"
            f" nohup {ROOT}/bin/topics-server-rs > {ROOT}/out/server.log 2>&1 &)"
            f" && (cd {shlex.quote(cwd)} && nohup {ROOT}/bin/node {ROOT}/driver.mjs {ROOT}/driver-config.json"
            f" > {ROOT}/out/driver.log 2>&1 &)",
        )
        meta: dict = {"arm": self.arm, "effort": self.effort, "model": model,
                      "max_output_tokens": _env(self, "TOPICS_BENCH_MAX_TOKENS")}
        context.metadata = meta
        # Poll so that a Harbor timeout (task cancelled) still leaves the
        # tokens spent so far on the context. A card cut there has delivered
        # nothing, so nothing of it is carried back: nobody would land it.
        while True:
            await asyncio.sleep(POLL_SEC)
            r = await environment.exec(f"cat {ROOT}/out/usage.json 2>/dev/null; echo; cat {ROOT}/out/done.json 2>/dev/null")
            for line in (r.stdout or "").splitlines():
                if not line.strip():
                    continue
                d = json.loads(line)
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
        for name in ("server.log", "driver.log", "chat.sse", "card.json", "card-history.json"):
            try:
                await environment.download_file(f"{ROOT}/out/{name}", Path(self.logs_dir) / f"topics-{name}")
            except Exception:
                pass
