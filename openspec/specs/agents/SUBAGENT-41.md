### Requirement: SUBAGENT-41 — The native engine does not offer the CLI's permission tool to its model

`approval_prompt` is the channel a CLI calls by itself through `--permission-prompt-tool`. The MCP `tools/list` SHALL keep publishing it, since the CLI needs to find it there and hides it from its own model. The native engine, with no CLI in between, SHALL NOT list it among the tools offered to the model.

#### Scenario: The tool list of a native turn
- **WHEN** the native engine builds the Topics tool schemas for a chat or a card
- **THEN** `approval_prompt` is not among them, and the MCP `tools/list` of the same profile still carries it
