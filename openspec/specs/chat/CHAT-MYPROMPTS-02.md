### Requirement: CHAT-MYPROMPTS-02 - Alt with the arrows walks through one's own messages

In the pane in front of the person, Alt+Up SHALL go to the top of the answer being
read, then to each earlier message of theirs; Alt+Down to the next one. It SHALL
work with the cursor in the empty composer or in no field, and leave a field that
holds text to its caret.

#### Scenario: from the empty composer

- **GIVEN** a chat at its end and the cursor in the empty composer
- **WHEN** Alt+Up is pressed three times
- **THEN** the view rests on a message at least two before the last

#### Scenario: with text written

- **GIVEN** the composer holds text
- **WHEN** Alt+Up is pressed
- **THEN** the transcript does not move
