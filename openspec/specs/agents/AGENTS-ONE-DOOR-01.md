### Requirement: AGENTS-ONE-DOOR-01 — One door to the agents, what they do on their own and the channels

The column SHALL carry one row, «Agents», above the Board, always, with or without the usage hub. It SHALL open one page with four kinds of place, each with its own address: «Now», the automations, the channels, and a page for each agent. The old Automations page SHALL no longer exist: a link to it, the command palette, the tray and a tab saved before SHALL open the automations' place. «Now» SHALL answer four questions, one box each: what waits for the person (a chat that asks, a workflow's step, a job to switch on or remove, an automation to decide), what is stopped or broken (a failed automation with retry and «Get it fixed», the channels, the hub, a source, the self-check, the agents' setup), who is at work, and what starts next, over the whole week on request. The row's badge SHALL count what waits and what needs fixing. At any width the content SHALL keep a reading width, so a name and its commands stay together.

#### Scenario: a link to the old page
- **WHEN** something opens Automations
- **THEN** the Agents page opens on the automations, in the one Agents tab

#### Scenario: a job to switch on
- **GIVEN** a job made without the person and never switched on
- **WHEN** «Now» opens
- **THEN** the job is among what waits, with the buttons that switch it on and remove it

#### Scenario: the channels do not answer
- **GIVEN** a channel service that reports a problem
- **WHEN** «Now» opens
- **THEN** its words are among what is stopped, and on the channels' place too
