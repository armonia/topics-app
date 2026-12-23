### Requirement: CHAT-RELOADNOTICE-01 - A notice on the phone never moves the field

On a phone, a notice about the connection or about unsent messages SHALL float
above the composer of the chat in front and take no room under it: the field and
the messages on screen stay where they are when it comes and when it goes, on a
reload too. The end of the conversation SHALL scroll above the notice, so nothing
stays covered. In an empty chat, whose field is centred, the notice SHALL stand
below it. With the drawer open, and on every other screen, the notice stands on
the buttons and reserves its own height.

#### Scenario: a reload over a slow link

- **GIVEN** a chat on a phone 375 px wide, empty or with messages, and a connection that does not open at once
- **WHEN** the page is reloaded, the notice appears, and the connection comes back
- **THEN** the field has one Y in every painted frame
