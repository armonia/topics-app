### Requirement: AUTO-05 — Ciò che aspetta la persona non va cercato
An automation stopped on a step's ok, waiting to be switched on, or whose last round failed, SHALL appear in the bell and in «Now», and clicking it SHALL open that automation's detail. A failed round SHALL say its own words, not those of a wait for an ok. Only the workflow stopped on a step SHALL be on the bell's number: a failed round and an automation nobody has switched on yet SHALL be listed under «Altro» (HUBBR-06). The next good round SHALL take the failure off, and so SHALL switching the automation off; the failure of a one-time job, which is off because it has run, SHALL stay. A one-time job whose date has passed SHALL NOT wait to be switched on. What a person does to an automation SHALL reach the bell at once.

#### Scenario: A stopped workflow
- **WHEN** a workflow stops for an ok while the panel is closed
- **THEN** the bell lists it, and clicking the row opens the automation with its steps and the ok button

#### Scenario: A failed round
- **WHEN** the last round of an automation that is on fails
- **THEN** the bell lists it once under «Altro», off its number, as a failed round

#### Scenario: The automation is put away
- **WHEN** an automation that kept failing is switched off
- **THEN** neither server leaves its failure on the bell

#### Scenario: The failure is over
- **WHEN** the next round of that automation ends well
- **THEN** the bell no longer lists it

#### Scenario: A date that passed
- **WHEN** a one-time job made by an agent was never switched on and its date has passed
- **THEN** neither server lists it as waiting
