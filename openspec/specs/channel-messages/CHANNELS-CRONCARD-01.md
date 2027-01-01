### Requirement: CHANNELS-CRONCARD-01 — A job that keeps failing becomes a board card

When the failure alert of a scheduled job is due on a second day in a row, the
channels service SHALL open a card on the board and with the tool named by
`failureCard` in `config.json`, keyed `cron-guasto:<id>`, carrying the job's name, the error and
the number of failed runs in a row. One job SHALL have one card: a later day
updates it. The first day SHALL open none, and an install that names no board or
no tool (the default) SHALL open none at all.

#### Scenario: three days of failures
- **GIVEN** a configured board and tool, and a job whose alert went out yesterday
- **WHEN** it is due again today, and again tomorrow
- **THEN** today the tool is asked for the card, and tomorrow for the same key, with no second card
