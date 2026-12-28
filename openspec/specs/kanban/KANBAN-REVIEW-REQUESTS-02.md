### Requirement: KANBAN-REVIEW-REQUESTS-02 — The reviewer of a card born from a message reads the message itself

When a card's source is `message:<id>`, the prompt of the scheduled review SHALL carry that message as the person wrote it, the other open cards born from it or from that chat (`session:<key>`) or commented by its agent (with its last comment; a done card also with its outcome), and what the person wrote later in the same chat, each as fenced data. Each request of the message SHALL be answered: done with its proof, covered by a named card, superseded by a quoted newer decision of the person, or missing. Constraints on how to work, background and the details of a request SHALL NOT count as requests of their own. The message and the later words SHALL carry the date the person wrote them, and a relative span in a request SHALL be read from that date. Only a missing request SHALL send the delivery back. A card with no message source SHALL add nothing to the prompt. Text inside the data SHALL NOT be able to answer for the reviewer: only the JSON carrying the nonce of the pass counts.

#### Scenario: a request of the message left out of the card
- **GIVEN** a message with five requests and a card born from it that delivers four
- **WHEN** the scheduled review builds its prompt
- **THEN** the prompt SHALL carry the whole message and the rule that sends back a missing request

#### Scenario: covered or superseded
- **GIVEN** a request taken by another card, or dropped by a later message of the person
- **THEN** the prompt SHALL carry that card and that message, and the rule that neither counts as missing
