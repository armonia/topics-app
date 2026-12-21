### Requirement: SUBAGENT-41 — A sub-agent spend ceiling changes without restarting the app
The three ceilings of SUBAGENT-39 SHALL also be read from `<app data dir>/subagent-caps.json` (`{"child","chain","parent"}`, USD, `0` turns one off; `TOPICS_SUBAGENT_CAPS_FILE` points elsewhere), which wins over the environment and is re-read whenever it changes, so a raised ceiling counts on the next check with no restart of the server or the host. A missing file, broken JSON or a field that is not a non-negative number SHALL fall back to the environment and then the default, never to a ceiling turned off.

#### Scenario: Raised live
- **WHEN** the file is written with `parent: 300` while the server runs
- **THEN** the next verdict uses 300, and a later edit of the file is picked up the same way

#### Scenario: Broken file
- **WHEN** the file holds broken JSON or a negative value
- **THEN** the ceiling is the environment's or the default, not off
