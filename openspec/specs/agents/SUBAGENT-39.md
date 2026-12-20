### Requirement: SUBAGENT-39 — A sub-agent past its spend ceiling is stopped and the parent is told
A native child, grandchildren included, that spends more than its ceiling (default 15 USD, `TOPICS_SUBAGENT_CAP_USD`), or a chain of sub-agents more than the chain ceiling (default 40 USD, `TOPICS_SUBAGENT_CHAIN_CAP_USD`), SHALL be stopped while its turn runs and its result SHALL reach the parent as failed, naming the cap. `0` turns a ceiling off.

#### Scenario: Low ceiling
- **WHEN** the child's spend, with its descendants, passes the ceiling
- **THEN** the verdict is over and names the amount; a chain of grandchildren counts toward the chain ceiling
