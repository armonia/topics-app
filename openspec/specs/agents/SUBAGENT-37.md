### Requirement: SUBAGENT-37 — A native sub-agent's turns are in the usage ledger under its project
Each finished turn of a sub-agent on the Topics engine SHALL file one `usage_records` row (purpose `subagent`, the child's session key and topic, its measured tokens and cost, `project_path` = the child's cwd), so the project's live usage counts it.

#### Scenario: A finished child turn files a row
- **WHEN** a native child's turn is reported
- **THEN** one row with the cwd as project path exists, and a turn with no measured tokens files none
