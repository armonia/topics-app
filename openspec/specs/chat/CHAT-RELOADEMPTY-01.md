### Requirement: CHAT-RELOADEMPTY-01 - Reloading an empty chat moves nothing

A chat this device already saw empty SHALL be painted centred from its first
frame, with its greeting, starters and model line, while its history is still
being read: the emptiness is read from the local copy, never awaited from the
server. The first message SHALL drop that knowledge at once. When the server
answers with messages after all, the field SHALL go down once, without a skeleton
and without climbing back. A chat with messages SHALL never pass through the
centre.

#### Scenario: the server is slow

- **GIVEN** an empty chat already opened on this device, and a history that takes two seconds
- **WHEN** the page is reloaded
- **THEN** the field has one Y in every painted frame, and the greeting appears in the same frame as the field

#### Scenario: messages arrived elsewhere

- **GIVEN** a chat the device knows as empty
- **WHEN** the history answers with twelve messages
- **THEN** the field slides from the centre to the bottom once and the last message is in view

#### Scenario: the stylesheet arrives after the app

- **GIVEN** a chat with messages and a stylesheet that is still loading when the app starts
- **WHEN** the page is reloaded
- **THEN** the field has its own height from the first painted frame

#### Scenario: the stylesheet never arrives

- **GIVEN** a stylesheet that never answers
- **WHEN** the page is reloaded
- **THEN** the app starts all the same, at most two seconds later
