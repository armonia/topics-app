### Requirement: FEEDCOST-12 — The title of a delegated job is worked out once

The view of agents and jobs is worked out again at every change of any chat and
every few seconds, over the whole queue of the hub: more than a thousand prompts,
millions of characters. The title of a prompt depends on its text alone, so a text
already read SHALL NOT be read again, also when it comes back in a new answer of
the hub. The texts kept SHALL have a ceiling.

#### Scenario: a chat changes while the view is open
- **GIVEN** the view of agents and jobs on a queue already titled
- **WHEN** the state of a chat changes, or the hub answers again with the same queue
- **THEN** no prompt SHALL be read again
