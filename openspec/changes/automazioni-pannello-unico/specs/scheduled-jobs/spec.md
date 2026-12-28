## ADDED Requirements

### Requirement: AUTO-01 — Un pannello solo per ciò che parte da sé
The Automations panel SHALL list everything that starts by itself in three sections, in this order: what needs a look, what starts next, what is off. Recurring cards SHALL be listed and edited there, keeping their column, labels, prompt and model. The board SHALL NOT offer a separate door to them. A recurrence that existed before SHALL stay with the same schedule, text and on/off state.

#### Scenario: The recurrences of before
- **WHEN** a database holds board recurrences, some on and some off, and the server is updated
- **THEN** each one is an automation with the same schedule and text, on if it was on and off if it was off, and none is added or lost

### Requirement: AUTO-02 — Un workflow è un'automazione a passi
An automation MAY run a workflow: up to 12 steps, each an agent turn or a command, run one after the other in one round. A step that does not end well SHALL end the round and nothing after it SHALL run. A round SHALL keep its own copy of the steps. A command lost with the machine SHALL NOT start the workflow again from the first step.

#### Scenario: Steps in order
- **WHEN** the first step of a round ends well
- **THEN** the next one starts in the same round, and the detail shows which steps are done, which is running and which are to come

### Requirement: AUTO-03 — Il workflow si ferma dove serve l'ok della persona
A step MAY ask for the person's ok. The round SHALL stop before it, holding no run slot, until the person says ok or «not now». Only the person SHALL answer, and only for the step they were shown. A workflow made without the person SHALL be born off, whatever the setting about agent jobs says.

#### Scenario: The ok
- **WHEN** a round reaches a step that asks for an ok
- **THEN** nothing of that step runs until the person says ok, and «not now» ends the round

#### Scenario: A workflow made by an agent
- **WHEN** an agent creates a workflow while agent jobs start by themselves
- **THEN** the workflow is off and waits for the person to switch it on

### Requirement: AUTO-04 — Un solo «Nuova automazione»
The panel SHALL have one action that makes an automation: it asks when it starts and what it does (an agent, a script or a workflow), and shows the next occurrences before saving.

#### Scenario: Making an agent automation
- **WHEN** a person writes what the agent has to do and when
- **THEN** the automation is listed with its next round

### Requirement: AUTO-05 — Ciò che aspetta la persona non va cercato
An automation stopped on a step's ok, waiting to be switched on, or whose last round failed, SHALL appear in the bell and in «Now», and clicking it SHALL open that automation's detail.

#### Scenario: A stopped workflow
- **WHEN** a workflow stops for an ok while the panel is closed
- **THEN** the bell lists it, and clicking the row opens the automation with its steps and the ok button

#### Scenario: A failed round
- **WHEN** the last round of an automation that is on fails
- **THEN** the bell lists it once

## REMOVED Requirements

### Requirement: SCHED-12 — An agent job becomes a card job only on a confirmed board
**Reason**: automations stay out of the board (decision of 28/12).

### Requirement: SCHED-13 — The Automations panel converts an agent job on a board the person picks
**Reason**: automations stay out of the board (decision of 28/12).
