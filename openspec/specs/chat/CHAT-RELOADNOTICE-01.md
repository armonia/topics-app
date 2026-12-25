### Requirement: CHAT-RELOADNOTICE-01 - A notice on the phone never moves the field

On a phone, a notice about the connection or about unsent messages SHALL float
above the composer of the chat in front and take no room under it: the field
stays where it is when it comes and when it goes, on a reload too. A reader at
the end of the conversation SHALL have the whole last line above the notice at
once, with no gesture, whatever the notice's height, a new message included; the
text SHALL go back down when the notice goes. A reader further up SHALL NOT be
moved. In an empty chat, whose field is centred, the notice SHALL stand
below it. With the drawer open, and on every other screen, the notice stands on
the buttons and reserves its own height.

#### Scenario: a reload over a slow link

- **GIVEN** a chat on a phone 375 px wide, empty or with messages, and a connection that does not open at once
- **WHEN** the page is reloaded, the notice appears, and the connection comes back
- **THEN** the field has one Y in every painted frame

#### Scenario: a notice that stays for hours

- **GIVEN** a chat on a phone read at its end, and the usage notice appearing over its composer
- **THEN** the last line stands whole above the notice without the reader touching the screen, and the field does not move

#### Scenario: reading further up

- **GIVEN** a chat on a phone scrolled up by some messages
- **WHEN** a notice comes, grows and goes
- **THEN** the message being read does not move
