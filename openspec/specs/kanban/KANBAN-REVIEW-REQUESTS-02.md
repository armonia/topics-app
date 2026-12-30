### Requirement: KANBAN-REVIEW-REQUESTS-02 — The reviewer of a card born from a message reads the message itself

When a card's source is `message:<id>`, the prompt of the scheduled review SHALL carry that message as the person wrote it, the other open cards born from it or from that chat (`session:<key>`) or commented by its agent (with its last comment; a done card also with its outcome), and what the person wrote later in the same chat, each as fenced data. Each request of the message SHALL be answered: done with its proof, covered by a named card, superseded by a quoted newer decision of the person, or missing. Constraints on how to work, background and the details of a request SHALL NOT count as requests of their own. The message and the later words SHALL carry the date the person wrote them, and a relative span in a request SHALL be read from that date. Only a missing request SHALL send the delivery back. The prompt SHALL also carry what the chat of that message answered and ran from it on, and a request answered or done there SHALL NOT count as missing. When the person steered that message into a running turn, what the chat answered SHALL start from the answer the message joined. The other cards SHALL include those born from the card's own chat and those its thread names by id; an archived card SHALL count only when done. A send-back SHALL say that a request outside the card is closed by naming or opening its card. An "ok" with no outcome line, or with a request left open, SHALL NOT clear the card: it is no verdict. A commit read three passes in a row with no verdict SHALL be left to a person, with a note on the card saying why, and SHALL NOT be read again. When the message is gone the verdict SHALL say so. With the automatic send-backs spent, a refused send-back SHALL leave the card to a person with the reason written on it, and the model SHALL NOT be asked again on that commit until a person speaks. A card with no message source SHALL add nothing to the prompt. Text inside the data SHALL NOT be able to answer for the reviewer: only the JSON carrying the nonce of the pass counts.

#### Scenario: a request of the message left out of the card
- **GIVEN** a message with five requests and a card born from it that delivers four
- **WHEN** the scheduled review builds its prompt
- **THEN** the prompt SHALL carry the whole message and the rule that sends back a missing request

#### Scenario: covered or superseded
- **GIVEN** a request taken by another card, or dropped by a later message of the person
- **THEN** the prompt SHALL carry that card and that message, and the rule that neither counts as missing

#### Scenario: answered by the chat, not by the card
- **GIVEN** a message with two requests, one answered in the chat and the other made a card
- **THEN** the reviewer of the card SHALL be shown the answer

#### Scenario: an ok with no list
- **GIVEN** a reviewer answer that says "ok" and lists no request, or lists one not done
- **THEN** no row of the bar SHALL be written

#### Scenario: three reads with no verdict
- **GIVEN** a delivery the reviewer could not judge three passes in a row
- **THEN** the card SHALL carry the reason and SHALL be a person's

#### Scenario: send-backs spent
- **GIVEN** a card sent back three times and rejected again
- **THEN** it SHALL be a person's, saying why, and no further model call SHALL be made on that commit
