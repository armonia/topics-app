### Requirement: SUBAGENT-39 — A sub-agent past its spend ceiling is stopped and the parent is told
A native child, grandchildren included, that spends more than its ceiling (default 4% of one account's week; 15 USD when the unit is `currency`; `TOPICS_SUBAGENT_CAP_PCT` / `TOPICS_SUBAGENT_CAP_USD`), or a chain of sub-agents more than the chain ceiling (default 10%, or 40 USD; `TOPICS_SUBAGENT_CHAIN_CAP_PCT` / `_USD`), SHALL be stopped while its turn runs and its result SHALL reach the parent as failed, naming the cap. The children of one chat add up: all the sub-agents of a parent chat SHALL stop, and a new one SHALL not start, once together they pass the parent ceiling over 24 hours (default 12%, or 50 USD; `TOPICS_SUBAGENT_PARENT_CAP_PCT` / `_USD`), even when each one is under its own. The ceilings are written in the unit chosen in Settings (`pct` by default, `points`, `currency`; env `TOPICS_SUBAGENT_CAP_UNIT`) and the stop message speaks that unit, with no dollars when it is a percent. The parent chat can unblock a stopped child with `send_to_agent(raise_cap: true)`, which multiplies that chat's ceilings by one more step for 24 hours. `0` turns a ceiling off. A child running on a paired node counts in that parent ceiling too, with what its run reports report, and once the ceiling is passed the parent SHALL not start a child on a node either. In `pct` and `points` the spend is converted with the ratio measured from the quota history (the last one known); while none was ever measured those units stop nothing.

#### Scenario: Low ceiling
- **WHEN** the child's spend, with its descendants, passes the ceiling
- **THEN** the verdict is over and names the amount; a chain of grandchildren counts toward the chain ceiling

#### Scenario: A turn nobody drives
- **WHEN** the child's chat opens a turn by itself (a finished command wakes it, a resume) and the spend passes the ceiling while that turn runs
- **THEN** the turn is stopped then, and the parent is told the ceiling was reached

#### Scenario: Many siblings
- **WHEN** 42 children of one chat each spent 5.70 USD
- **THEN** none passes the per-child ceiling, the parent ceiling is over and names the parent chat, and a child launched after that fails without calling the engine

#### Scenario: A child on a node
- **WHEN** the chat is past its parent ceiling, or passes it because of what a node child spent
- **THEN** a spawn that would go to a node is refused with the ceiling as the reason and the node is not asked for a run
