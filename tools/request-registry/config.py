"""Single place where everything that varies between users is read.

The file is ~/.topics/request-registry/config.json (override the path with the
REQUEST_REGISTRY_CONFIG environment variable). Every key is optional: a missing file, a
missing key or an unreadable file all fall back to the neutral defaults below, so the tool
runs out of the box and touches only ~/.topics/request-registry and the read-only sources.

Example (every key shown with its default; "~" is expanded):

    {
      "paths": {
        "registry": "~/.topics/request-registry/registry.jsonl",
        "state": "~/.topics/request-registry/state.json",
        "cache": "~/.topics/request-registry/cache/llm.jsonl",
        "outcomes": "~/.topics/request-registry/outcomes.jsonl",
        "outcomes_state_dir": "~/.topics/request-registry/outcomes",
        "lost_requests_note": "~/.topics/request-registry/lost-requests.md",
        "projects_dir": "~/.claude/projects",
        "rules_file": "~/.claude/CLAUDE.md",
        "topics_db": "~/.topics/app-data/data/topics.db"
      },
      "owner_ids": [],
      "secondary_source": {
        "dir_prefixes": [],
        "context_marker": "Conversation info:",
        "subagent_done_prefix": ""
      },
      "extra_agent_context_markers": [],
      "extra_prefilter_prefixes": [],
      "extra_stopwords": [],
      "commit_repos": [],
      "board": {"project_id": ""},
      "topics_api": {
        "base_url": "",
        "daemon_state_file": "~/.topics/daemon-state.json",
        "token_keychain_service": "",
        "token_keychain_account": "",
        "ca_file": ""
      },
      "providers": {
        "order": ["gemini", "groq"],
        "gemini": {"model": "gemini-3.6-flash", "keychain_service": "request-registry-gemini", "url": "..."},
        "groq": {"model": "openai/gpt-oss-120b", "keychain_service": "request-registry-groq", "url": "..."}
      },
      "bar": {"window_start": "", "window_end": "", "admitted_file": "", "sample_file": "", "out_dir": "~/.cache/request-registry/bar-last"}
    }

Environment overrides (win over the file): REQUEST_REGISTRY_REGISTRY, REQUEST_REGISTRY_STATE,
REQUEST_REGISTRY_CACHE, REQUEST_REGISTRY_TOPICS_URL, REQUEST_REGISTRY_BAR_OUT.
"""
import copy
import json
import os
from dataclasses import dataclass, field
from pathlib import Path

CONFIG_ENV = "REQUEST_REGISTRY_CONFIG"
SECRET_PLACEHOLDER = "request-registry"


def home_dir():
    return Path.home()


def default_config_path():
    return Path(os.environ.get(CONFIG_ENV) or home_dir() / ".topics" / "request-registry" / "config.json").expanduser()


def default_values():
    """Neutral defaults, built from Path.home() at call time (never at import time of a test fixture)."""
    root = home_dir() / ".topics" / "request-registry"
    return {
        "paths": {
            "registry": str(root / "registry.jsonl"),
            "state": str(root / "state.json"),
            "cache": str(root / "cache" / "llm.jsonl"),
            "outcomes": str(root / "outcomes.jsonl"),
            "outcomes_state_dir": str(root / "outcomes"),
            "lost_requests_note": str(root / "lost-requests.md"),
            "projects_dir": str(home_dir() / ".claude" / "projects"),
            "rules_file": str(home_dir() / ".claude" / "CLAUDE.md"),
            "topics_db": str(home_dir() / ".topics" / "app-data" / "data" / "topics.db"),
        },
        # Sender ids that count as "the user" in the secondary source. Empty = no filter by sender.
        "owner_ids": [],
        # A secondary source is another agent runtime that writes Claude Code style transcripts for
        # messages relayed from chat apps. dir_prefixes are the starts of the folder names (inside
        # projects_dir) holding those transcripts. Empty = the source is off.
        "secondary_source": {
            "dir_prefixes": [],
            "context_marker": "Conversation info:",
            "subagent_done_prefix": "",
        },
        "extra_agent_context_markers": [],
        "extra_prefilter_prefixes": [],
        "extra_stopwords": [],
        "commit_repos": [],
        "board": {"project_id": ""},
        "topics_api": {
            "base_url": "",
            "daemon_state_file": str(home_dir() / ".topics" / "daemon-state.json"),
            "token_keychain_service": "",
            "token_keychain_account": "",
            "ca_file": "",
        },
        "providers": {
            "order": ["gemini", "groq"],
            "gemini": {
                "model": "gemini-3.6-flash",
                "keychain_service": "request-registry-gemini",
                "url": "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            },
            "groq": {
                "model": "openai/gpt-oss-120b",
                "keychain_service": "request-registry-groq",
                "url": "https://api.groq.com/openai/v1/chat/completions",
            },
        },
        "bar": {
            "window_start": "",
            "window_end": "",
            "admitted_file": "",
            "sample_file": "",
            "out_dir": str(home_dir() / ".cache" / "request-registry" / "bar-last"),
        },
    }


def merge(base, override):
    """Deep merge: dicts merge key by key, anything else in `override` replaces the default."""
    result = copy.deepcopy(base)
    if not isinstance(override, dict):
        return result
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = merge(result[key], value)
        elif key in result:
            result[key] = value
    return result


def read_file(path):
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def as_path(value):
    return Path(str(value)).expanduser()


def as_list(value):
    return [str(item) for item in value] if isinstance(value, list) else []


@dataclass(frozen=True)
class Settings:
    registry: Path
    state: Path
    cache: Path
    outcomes: Path
    outcomes_state_dir: Path
    lost_requests_note: Path
    projects_dir: Path
    rules_file: Path
    topics_db: Path
    owner_ids: frozenset
    secondary_dir_prefixes: tuple
    secondary_context_marker: str
    secondary_subagent_done_prefix: str
    extra_agent_context_markers: tuple
    extra_prefilter_prefixes: tuple
    extra_stopwords: frozenset
    commit_repos: tuple
    board_project_id: str
    topics_base_url: str
    topics_daemon_state_file: Path
    topics_token_service: str
    topics_token_account: str
    topics_ca_file: str
    provider_order: tuple
    providers: dict = field(default_factory=dict)
    bar_window_start: str = ""
    bar_window_end: str = ""
    bar_admitted_file: str = ""
    bar_sample_file: str = ""
    bar_out_dir: Path = Path(".")


def load(path=None):
    """Read the config file (if any), apply defaults and environment overrides, return Settings."""
    values = merge(default_values(), read_file(path or default_config_path()))
    paths = values["paths"]
    environment = os.environ
    topics_api = values["topics_api"]
    secondary = values["secondary_source"]
    bar = values["bar"]
    return Settings(
        registry=as_path(environment.get("REQUEST_REGISTRY_REGISTRY") or paths["registry"]),
        state=as_path(environment.get("REQUEST_REGISTRY_STATE") or paths["state"]),
        cache=as_path(environment.get("REQUEST_REGISTRY_CACHE") or paths["cache"]),
        outcomes=as_path(paths["outcomes"]),
        outcomes_state_dir=as_path(paths["outcomes_state_dir"]),
        lost_requests_note=as_path(paths["lost_requests_note"]),
        projects_dir=as_path(paths["projects_dir"]),
        rules_file=as_path(paths["rules_file"]),
        topics_db=as_path(paths["topics_db"]),
        owner_ids=frozenset(as_list(values["owner_ids"])),
        secondary_dir_prefixes=tuple(as_list(secondary["dir_prefixes"])),
        secondary_context_marker=str(secondary["context_marker"]),
        secondary_subagent_done_prefix=str(secondary["subagent_done_prefix"]),
        extra_agent_context_markers=tuple(as_list(values["extra_agent_context_markers"])),
        extra_prefilter_prefixes=tuple(item.casefold() for item in as_list(values["extra_prefilter_prefixes"])),
        extra_stopwords=frozenset(item.casefold() for item in as_list(values["extra_stopwords"])),
        commit_repos=tuple(as_path(item) for item in as_list(values["commit_repos"])),
        board_project_id=str(values["board"]["project_id"]),
        topics_base_url=str(environment.get("REQUEST_REGISTRY_TOPICS_URL") or topics_api["base_url"]),
        topics_daemon_state_file=as_path(topics_api["daemon_state_file"]),
        topics_token_service=str(topics_api["token_keychain_service"]),
        topics_token_account=str(topics_api["token_keychain_account"]),
        topics_ca_file=str(topics_api["ca_file"]),
        provider_order=tuple(as_list(values["providers"]["order"])),
        providers={name: dict(values["providers"][name]) for name in ("gemini", "groq")},
        bar_window_start=str(bar["window_start"]),
        bar_window_end=str(bar["window_end"]),
        bar_admitted_file=str(bar["admitted_file"]),
        bar_sample_file=str(bar["sample_file"]),
        bar_out_dir=as_path(environment.get("REQUEST_REGISTRY_BAR_OUT") or bar["out_dir"]),
    )
