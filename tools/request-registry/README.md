# request-registry

No request lost (macOS). It reads what you asked your coding agents (Claude Code transcripts,
optionally a second agent runtime and the Topics database), asks an LLM to extract the requests,
decisions and rules, and appends them to an append-only registry. Then it follows each request to
its outcome: done, rejected, alive or lost. When a board is configured, a request nobody is working
on becomes a card.

Standard library only (Python 3). The transcripts and the Topics database are read-only. Nothing
leaves the machine except the calls to the LLM provider you configure (Gemini, Groq) and to your
own local Topics server.

## Commands

```
python3 registry.py run [--no-board]
python3 registry.py ingest --file messages.json
python3 registry.py replay --from 2026-10-01 --to 2026-10-07 --out replay.jsonl [--exclude-source secondary|claude|topics]
python3 outcomes.py check
python3 bar.py [--selftest]
python3 bar_outcomes.py [--mutation]
```

- `run`: incremental scan of every source since the last cursor. New voices are appended to the
  registry; with a board configured, unattended requests become cards. `--no-board` neither reads
  nor writes the board. Exits 4 if the extraction failed (the cursor does not move).
- `ingest`: adds the requests of a JSON list of `{ts, label, text}` to the registry, without the
  board.
- `replay`: replays a fixed window into a file, never touching the live registry.
- `outcomes.py check`: finds the requests with no outcome after 48 hours, whose card was archived
  or closed without proof, and appends them to the lost-requests note (`paths.lost_requests_note`).
  A rejection or manual closing is a line in `outcomes.jsonl`: `{id, outcome, why, premise|proof}`.
- `bar.py`: quality bar of the registry, measured with a parser independent of `registry.py`. A
  check whose reference file is not configured is reported as SKIP. `--selftest` proves on synthetic
  data that checks 5 and 6 turn red on a mutation.
- `bar_outcomes.py`: bar of the outcome logic. `--mutation` removes the check and must exit non-zero.

Reference files of `bar.py` are JSON lists kept outside the repository. `bar.admitted_file`: items
with `admitted: true` that the registry must cover. `bar.sample_file`: entries with `msg_id`,
optional `other_references`, `expected_voices` (each with `author`) and `must_have_voices`.

## Configuration

`~/.topics/request-registry/config.json`, or the file named by `REQUEST_REGISTRY_CONFIG`. The file
is optional and so is every key: a missing key keeps its default, a broken file means all defaults.
The full list of keys with their defaults is in the docstring of `config.py`.

| Key | Default | Meaning |
|---|---|---|
| `paths.registry` | `~/.topics/request-registry/registry.jsonl` | The append-only registry. |
| `paths.state`, `paths.cache` | under `~/.topics/request-registry/` | Cursors and LLM cache. |
| `paths.outcomes`, `paths.outcomes_state_dir`, `paths.lost_requests_note` | under `~/.topics/request-registry/` | Outcome files. |
| `paths.projects_dir` | `~/.claude/projects` | Claude Code transcripts. |
| `paths.rules_file` | `~/.claude/CLAUDE.md` | Rules read to decide what a card is for. |
| `paths.topics_db` | `~/.topics/app-data/data/topics.db` | Topics database, opened read-only. |
| `owner_ids` | `[]` | Sender ids that count as you on the secondary source. |
| `secondary_source.dir_prefixes` | `[]` | Project directory prefixes of the secondary agent runtime. Empty means no secondary source. |
| `secondary_source.context_marker` | `Conversation info:` | Marker before the JSON context of a secondary message. |
| `extra_agent_context_markers`, `extra_prefilter_prefixes`, `extra_stopwords` | `[]` | Extend the filters. |
| `commit_repos` | `[]` | Repositories searched for commits that carried out a request. |
| `board.project_id` | empty | Board that receives the cards. Empty means no cards. |
| `topics_api.base_url` | empty | Local Topics server. |
| `providers.order` | `["gemini", "groq"]` | LLM providers, in order. Keys are read from the macOS Keychain (`keychain_service`). |
| `bar.*` | empty | Window and reference files of `bar.py`. |

Environment overrides: `REQUEST_REGISTRY_REGISTRY`, `REQUEST_REGISTRY_STATE`,
`REQUEST_REGISTRY_CACHE`, `REQUEST_REGISTRY_TOPICS_URL`, `REQUEST_REGISTRY_BAR_OUT`.

## Tests

```
cd tools/request-registry && python3 -m unittest discover -s tests
```
