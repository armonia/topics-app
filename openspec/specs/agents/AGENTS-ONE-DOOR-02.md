### Requirement: AGENTS-ONE-DOOR-02 — One list of automations, by project

The hub's jobs, the jobs of Topics and the computer's own apps SHALL be rows of one list, each automation once, grouped by project and, on request, by agent, purpose or system. A group with something to look at SHALL come first, and in a group what waits and what is broken first; a long group SHALL fold what is fine or off, never what needs a look. The list SHALL filter by name, project and agent, to what needs a look and to what is off. A row SHALL say when it starts, who does it, how the last round went, the last 24 hours and the next round, SHALL carry its switch where it can be commanded, and SHALL open in place on its reason, rounds, steps, facts, votes, notes and commands. A job that fires once SHALL stay in a group of its own.

#### Scenario: 117 automations
- **GIVEN** 116 jobs in order and one to switch on, with no project
- **WHEN** the list opens
- **THEN** the one to switch on is the first, the group shows five rows and says how many are folded

#### Scenario: with no hub
- **GIVEN** nobody answers on the hub's address
- **WHEN** the list opens
- **THEN** the jobs of Topics and the self-check are there, whole, and nothing of the hub is read
