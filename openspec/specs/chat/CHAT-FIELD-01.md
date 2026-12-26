### Requirement: CHAT-FIELD-01 - The composer field grows with the text up to half the pane

The text field SHALL be as tall as its text up to half the height of its pane,
less the strips, attachments and controls that share its block, and never capped
below 140 px; past that it scrolls. The cap SHALL follow the pane when it changes
height, the phone's keyboard included. Only when the text does not fit, a button
SHALL enlarge the field up to 80% of the pane and back, keeping text, caret and
focus; sending or shortening the text SHALL give the size back. An empty chat
SHALL keep its greeting on screen. A reader further up the conversation SHALL not
be moved.

#### Scenario: a long prompt

- **GIVEN** a pane 900 px tall
- **WHEN** 40 lines are written
- **THEN** the composer block takes half the pane and the enlarge button is offered

#### Scenario: a reader one step up from the end

- **GIVEN** a chat scrolled up by 40 px from its end
- **WHEN** the field grows, is enlarged and is reduced
- **THEN** the message being read stays where it is

#### Scenario: five lines

- **GIVEN** the same pane
- **WHEN** five lines are written
- **THEN** all five are visible and no button is shown
