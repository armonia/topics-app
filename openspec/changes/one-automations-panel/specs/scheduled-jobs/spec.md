## ADDED Requirements

### Requirement: AUTO-01 — Un pannello solo per ciò che parte da sé
The Automations panel SHALL list everything that starts by itself in three sections, in this order: what needs a look, what starts next, what is off. Recurring cards SHALL be listed and edited there, keeping their column, labels, prompt and model. The board SHALL NOT offer a separate door to them. A recurrence that existed before SHALL stay with the same schedule, text and on/off state.

#### Scenario: The recurrences of before
- **WHEN** a database holds board recurrences, some on and some off, and the server is updated
- **THEN** each one is an automation with the same schedule and text, on if it was on and off if it was off, and none is added or lost

### Requirement: AUTO-02 — Un workflow è un'automazione a passi
An automation MAY run a workflow: up to 12 steps, each an agent turn or a command, run one after the other in one round. A step that does not end well SHALL end the round and nothing after it SHALL run. A round SHALL keep its own copy of the steps. A command lost with the machine SHALL NOT start the workflow again from the first step. While a round of a workflow is open, «run now» SHALL be refused.

#### Scenario: Run now beside a stopped round
- **WHEN** a round is stopped on an ok and somebody asks to run the workflow now
- **THEN** the request is refused and no step runs twice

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
An automation stopped on a step's ok, waiting to be switched on, or whose last round failed, SHALL appear in the bell and in «Now», and clicking it SHALL open that automation's detail. A failed round SHALL say its own words, not those of a wait for an ok, and SHALL be on the bell's number. The next good round SHALL take it off. A one-time job whose date has passed SHALL NOT wait to be switched on. What a person does to an automation SHALL reach the bell at once.

#### Scenario: A stopped workflow
- **WHEN** a workflow stops for an ok while the panel is closed
- **THEN** the bell lists it, and clicking the row opens the automation with its steps and the ok button

#### Scenario: A failed round
- **WHEN** the last round of an automation that is on fails
- **THEN** the bell lists it once, counted, as a failed round

#### Scenario: The failure is over
- **WHEN** the next round of that automation ends well
- **THEN** the bell no longer lists it

#### Scenario: A date that passed
- **WHEN** a one-time job made by an agent was never switched on and its date has passed
- **THEN** neither server lists it as waiting

### Requirement: AUTO-06 — Stato e interruttore sono di chi esegue
A job that both Jarvis and Topics know SHALL show the state of the one that runs it, and its switch and commands SHALL reach that one. Topics runs it when its copy is on and not in shadow mode; otherwise Jarvis does. Whether Jarvis runs a job SHALL be read from its own word on it (`engineEnabled`), never from the state of the Topics copy: when that word is missing, the state SHALL be shown as unknown and the commands held, and the row SHALL say why. The panel SHALL NOT offer a command that switches a second engine on for the same job. A job on in both SHALL be shown as broken, and switching it off SHALL switch both off. The old routes (`/api/cron/jobs`) SHALL list the jobs Topics knows too, with their state; they SHALL refuse to switch on, run or delete one only while its Topics copy is on (not in shadow mode), and SHALL always switch it off. Until Jarvis has listed its jobs, the switch and the run of an off copy brought over from Jarvis SHALL be held, and the row SHALL say why.

#### Scenario: On in Jarvis, off in Topics
- **WHEN** a job brought over from Jarvis is off in Topics and on in Jarvis
- **THEN** it reads as on, and its switch turns the Jarvis job off, leaving the Topics copy off

#### Scenario: On in Topics, paused in Jarvis
- **WHEN** a job is on in Topics and paused in Jarvis
- **THEN** it reads as on and is never said to start twice

#### Scenario: The switch command on a job both know
- **WHEN** `cron disable` names a job Jarvis runs itself and Topics holds a copy of
- **THEN** both are off
- **AND WHEN** `cron enable` names a job Jarvis already runs
- **THEN** the Topics copy stays off and the command says so

#### Scenario: A Jarvis that does not say
- **WHEN** the list comes from a `jarvis-channels` without `engineEnabled`
- **THEN** the switch of a job both know is held and its row says why

#### Scenario: Jarvis has not answered yet
- **WHEN** the panel is open and the list of Jarvis jobs is still loading or failed
- **THEN** an off copy brought over from Jarvis cannot be switched on or run, and its row says why

### Requirement: AUTO-07 — «Annulla» annulla
Cancelling the form of an automation SHALL drop the text typed in it. A kept text whose saved value changed meanwhile SHALL NOT be written over it until the person chooses.

#### Scenario: Cancel, then change the hour
- **WHEN** a person types a new text, cancels, and reopens the form to change the hour
- **THEN** the saved text is shown and kept

## REMOVED Requirements

### Requirement: SCHED-12 — An agent job becomes a card job only on a confirmed board
**Reason**: automations stay out of the board (decision of 28/12).

### Requirement: SCHED-13 — The Automations panel converts an agent job on a board the person picks
**Reason**: automations stay out of the board (decision of 28/12).
