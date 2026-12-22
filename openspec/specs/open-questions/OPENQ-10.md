### Requirement: OPENQ-10 - An open question shows the pictures it is about, large enough to decide by looking

The system SHALL accept on `ask_open_question` up to four pictures of the question and one per option, in the form `ask_user_question` takes them, and SHALL refuse by name a picture that is not on disk. The deck above the composer SHALL draw them with the question, also where the page's origin is not the server's: one picture alone takes the card's width; two or more stand in a row, at least 240 pixels tall on a desktop, and one under the other at the card's width on a phone. Each SHALL say that it enlarges; touching it SHALL open it full screen, with zoom and a way to the other pictures, and SHALL NOT answer. The answers SHALL stay in reach, and the card SHALL open with the pictures in view and fold to its question. The bell SHALL say how many pictures there are and open them full screen without closing. The question that stops the agent (`ask_user_question`) SHALL draw its pictures and those of its options at the same sizes, with the same viewer. A question stored before the pictures SHALL read as it did.

#### Scenario: The person decides by looking

- **GIVEN** an open question with two pictures, in a window whose origin is not the server's
- **WHEN** the person opens the chat, enlarges a picture, moves to the other, closes and picks an option
- **THEN** both are painted at their size, nothing is answered by looking, and the option's text reaches the agent

#### Scenario: The conversation is needed

- **GIVEN** the same question on the deck
- **WHEN** the person folds the card
- **THEN** only the question's line stays, and opening it brings the pictures back

#### Scenario: From the bell

- **GIVEN** an open question with pictures
- **WHEN** the person opens them from its row in the bell and closes the viewer
- **THEN** the bell is still open with the question
