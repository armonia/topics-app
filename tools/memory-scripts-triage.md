# Memory scripts triage (card ace708bd, rest of e8375126)

Verdict for each script of the owner's personal agent home that touches memory:
ported into Topics, covered by `server/memory/stores.ts`, or discarded from Topics.
Checked against the live machine (server up, launchd job loaded, callers found).

| Piece | Verdict | Reason |
|---|---|---|
| `memory-sync-state`, `memory-sync-test` | Not ported, stays in the agent home | It reads the owner's nightly maintenance log and is called by the maintenance script and the usage hub. `stores.ts` discovers and searches card folders; it has no notion of a backup run. |
| `aimem-sync` | Discarded from Topics | Rebases one person's fork of a third-party memory server. No product meaning. |
| `aimem-bar` | Discarded from Topics | Acceptance check of that same third-party server (health, hooks, group-chat filter). |
| `aimem-import-segnali` | Discarded from Topics | Imports one person's private corrections file into that server. Personal data and format. |
| `router/scripts/idle_serve.py` | Not ported, stays | launchd socket activation used by the owner's local router only; Topics has its own server lifecycle. |
| `memblocks` (+ plist, test) | Not ported, stays | Rewrites the agent's three core blocks from its cards with a model, on a schedule, and a Rust service calls it. `stores.ts` only reads and writes cards; `index-budget.ts` and `roles.ts` cover the index cap, not block synthesis. A generic version would be a new feature, not a port. |

Outcome: nothing is ported, so no removal commit is due in the agent-home repo.
