### Requirement: SUBAGENT-39 — A sub-agent past its spend ceiling is stopped and the parent is told
A native child, grandchildren included, that spends more than its ceiling (default 15 USD, `TOPICS_SUBAGENT_CAP_USD`), or a chain of sub-agents more than the chain ceiling (default 40 USD, `TOPICS_SUBAGENT_CHAIN_CAP_USD`), SHALL be stopped while its turn runs and its result SHALL reach the parent as failed, naming the cap. The children of one chat add up: all the sub-agents of a parent chat SHALL stop, and a new one SHALL not start, once together they pass the parent ceiling over 24 hours (default 50 USD, `TOPICS_SUBAGENT_PARENT_CAP_USD`), even when each one is under its own. `0` turns a ceiling off.

#### Scenario: Low ceiling
- **WHEN** the child's spend, with its descendants, passes the ceiling
- **THEN** the verdict is over and names the amount; a chain of grandchildren counts toward the chain ceiling

#### Scenario: Many siblings
- **WHEN** 42 children of one chat each spent 5.70 USD
- **THEN** none passes the per-child ceiling, the parent ceiling is over and names the parent chat, and a child launched after that fails without calling the engine
