### Requirement: AUTO-05 — Ciò che aspetta la persona non va cercato
An automation stopped on a step's ok, waiting to be switched on, or whose last round failed, SHALL appear in the bell and in «Now», and clicking it SHALL open that automation's detail. A failed round SHALL be in sight in the bell, in a section of its own outside «Altro», and on the bell's number, as the workflow stopped on a step is: one row per automation and never one per round, with the sign of an error, which one it is, how many rounds failed in a row and when the first of them was. An automation nobody has switched on yet SHALL be listed under «Altro», off the number (HUBBR-06). The next good round SHALL take the failure off, and so SHALL switching the automation off; the failure of a one-time job, which is off because it has run, SHALL stay. A one-time job whose date has passed SHALL NOT wait to be switched on. What a person does to an automation SHALL reach the bell at once.

#### Scenario: A stopped workflow
- **WHEN** a workflow stops for an ok while the panel is closed
- **THEN** the bell lists it, and clicking the row opens the automation with its steps and the ok button

#### Scenario: A failed round
- **WHEN** the last round of an automation that is on fails
- **THEN** the bell shows it once, outside «Altro» and on its number, as a failed round
- **WHEN** it goes on failing
- **THEN** it is still one row, which says how many times in a row and since when

#### Scenario: The automation is put away
- **WHEN** an automation that kept failing is switched off
- **THEN** neither server leaves its failure on the bell

#### Scenario: The failure is over
- **WHEN** the next round of that automation ends well
- **THEN** the bell no longer lists it

#### Scenario: A date that passed
- **WHEN** a one-time job made by an agent was never switched on and its date has passed
- **THEN** neither server lists it as waiting
