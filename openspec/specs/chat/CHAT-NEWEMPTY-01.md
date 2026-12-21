### Requirement: CHAT-NEWEMPTY-01 — At most one empty new chat in the whole app, and it is the one in view

An empty new chat (no text, no attachments, no message) SHALL exist at most once
in the whole app, projects included, and only while it is the chat being looked
at. Asking for a new chat while an empty one exists SHALL focus that one; if it
sits in another project or group, it SHALL be closed (a project chat archived
silently) and the new one SHALL be born where it was asked. An empty new chat
left behind (tab, topic or project change) SHALL close by itself whether or not
it was touched, keeping the anti-bounce guards. A draft with text or attachments
SHALL stay. A second request during the creation round-trip of a project chat
SHALL await the same request, not create a second topic. Topics named "New Chat"
with no messages, no provider session, no initial message, not recent and not in
an open layout SHALL be archived once, reversibly.

#### Scenario: two clicks on the project «+» give one empty chat

- **GIVEN** a project with no empty new chat
- **WHEN** the project row «+» is clicked twice
- **THEN** one new chat exists and the field has focus

#### Scenario: a touched but empty chat disappears when left

- **GIVEN** a new chat in which the field was clicked but nothing typed
- **WHEN** another tab is selected
- **THEN** the empty chat is closed
