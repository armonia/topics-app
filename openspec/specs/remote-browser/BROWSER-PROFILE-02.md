### Requirement: BROWSER-PROFILE-02 — The person's sign-ins do not reach an agent by themselves

A sign-in of the person SHALL reach an agent only by an explicit gesture: a saved
session, a sign-in asked for by the agent on its own page, an import. Reading the
cookies of a tab SHALL answer with those of the open site only, whoever asks. An
agent SHALL NOT take a tab of the person to another site. A saved session laid
without being asked for SHALL NOT replace a sign-in the person's profile has.

#### Scenario: another device opens the tab
- **GIVEN** the person is signed in to two sites
- **WHEN** a phone opens the tab that shows one of them
- **THEN** the cookies of the other SHALL NOT leave the desktop

#### Scenario: an agent opens an address in a tab of the person
- **WHEN** the address is on another site
- **THEN** the tab SHALL stay where it is
- **AND** the agent SHALL be told to open a page of its own
