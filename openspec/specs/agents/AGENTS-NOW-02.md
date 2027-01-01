### Requirement: AGENTS-NOW-02 — A fault is one row per cause, with a human name

A broken automation SHALL be one row, however many rounds failed, saying how many in a row and since when. An automation whose last round went well after it broke SHALL NOT be listed, unless its message did not arrive or its outside proof failed. What is only broken SHALL be among what is broken even when the hub marks it for the person. A problem of the agents' setup SHALL be one row per kind; the ones that stop nothing SHALL be a number under the box, and a job that names no agent SHALL NOT be one on either server, since it opens a chat of its own and runs. An automation known only by its system's label SHALL be called by what it does or, with no description, by where and when it runs; the label SHALL stay in its technical details. An agent SHALL be listed once, whether named by its own id or by its folder.

#### Scenario: a fault that recovered
- **WHEN** an automation failed for days and its last round went well
- **THEN** it is not in «Now»

#### Scenario: a label for a name
- **GIVEN** an automation titled «com.acme.disk-check» that nobody described
- **WHEN** a list of the Agents page shows it
- **THEN** its name says where and when it runs, and the label is in the technical details

#### Scenario: one agent with two ids
- **GIVEN** the main agent, `main` in the registry and `jarvis` in its sessions
- **WHEN** the Agents page opens
- **THEN** it is listed once, with its sessions
