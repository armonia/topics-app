### Requirement: CONN-07 — Several accesses are added from one pasted list

The form of the Access section SHALL take a pasted list of accesses and SHALL show, before adding, their number, their names and why any of them cannot be added. One button SHALL add the good ones one at a time through the same reserved action as a single one (CONN-06); what is not added SHALL stay in the field, and a missing signature SHALL end the run without asking again.

#### Scenario: A mixed list
- **GIVEN** a registry with one access and a pasted list of four: two new ones, one without a name and one with the registered name
- **WHEN** the person presses the button
- **THEN** the two new ones SHALL be added, the other two SHALL stay in the field, each with its reason
