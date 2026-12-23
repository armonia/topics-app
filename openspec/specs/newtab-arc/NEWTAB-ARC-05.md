### Requirement: NEWTAB-ARC-05 — The tab changes type where it stands

When a choice opens something new, the tab SHALL keep its place in its row and
its group and SHALL become the chat, terminal, page, editor or project view
asked for, with no second tab and no empty frame of another tab between. The
browser context the empty tab held SHALL be released. A choice that belongs to
another project SHALL open there. When something fails the field SHALL keep its
text and its pictures and SHALL say so. A second Enter while the first is still
leaving SHALL do nothing.

A pasted picture SHALL be shown attached to the field and SHALL go with the
first message.

#### Scenario: a question becomes a chat in the same place
- **GIVEN** a project window with the new tab between two tabs
- **WHEN** a question is typed and Enter pressed
- **THEN** the tab between the two SHALL be the chat, with the question sent, and the number of tabs SHALL NOT change

#### Scenario: a picture goes with the message
- **GIVEN** a picture pasted in the new-tab field
- **WHEN** Enter is pressed
- **THEN** the chat's first message SHALL carry it
