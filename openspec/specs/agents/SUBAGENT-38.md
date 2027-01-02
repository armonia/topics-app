### Requirement: SUBAGENT-38 — A spawn with no model starts on the cheap model
A `spawn_agent` that names no model SHALL NOT inherit Opus or its long-window variant from the parent: with no profile, or a parent whose model is unknown, it runs on the plain default; a profile with no model that follows the parent drops the `[1m]` suffix of an Opus parent. Opus runs only when asked for.

#### Scenario: Unknown parent model
- **WHEN** a spawn names no model and the parent's model is not recorded
- **THEN** the child runs on the plain default model
