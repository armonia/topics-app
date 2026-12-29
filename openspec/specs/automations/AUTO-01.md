### Requirement: AUTO-01 — Un pannello solo per ciò che parte da sé
The Automations panel SHALL list everything that starts by itself in three sections, in this order: what needs a look, what starts next, what is off. Recurring cards SHALL be listed and edited there, keeping their column, labels, prompt and model. The board SHALL NOT offer a separate door to them. A recurrence that existed before SHALL stay with the same schedule, text and on/off state.

#### Scenario: The recurrences of before
- **WHEN** a database holds board recurrences, some on and some off, and the server is updated
- **THEN** each one is an automation with the same schedule and text, on if it was on and off if it was off, and none is added or lost
