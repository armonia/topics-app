### Requirement: AUTO-03 — Il workflow si ferma dove serve l'ok della persona
A step MAY ask for the person's ok. The round SHALL stop before it, holding no run slot, until the person says ok or «not now». Only the person SHALL answer, and only for the step they were shown. A workflow made without the person SHALL be born off, whatever the setting about agent jobs says.

#### Scenario: The ok
- **WHEN** a round reaches a step that asks for an ok
- **THEN** nothing of that step runs until the person says ok, and «not now» ends the round

#### Scenario: A workflow made by an agent
- **WHEN** an agent creates a workflow while agent jobs start by themselves
- **THEN** the workflow is off and waits for the person to switch it on
