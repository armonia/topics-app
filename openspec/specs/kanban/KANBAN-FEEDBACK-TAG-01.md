### Requirement: KANBAN-FEEDBACK-TAG-01 — Every feedback tag asked for is printed next to its comment

The kickoff of a board card names the tags of the feedback the delivery has to answer, and leaves their text in the thread. `get_task` and `get_global_task` SHALL print each of those tags next to the comment it stands for, and SHALL print no other tag. Kickoff, readers and delivery gate SHALL pick the feedback with the same rule.

The bare line the channels bridge writes about the Discord thread it opened (`Thread Discord «title»: link`) SHALL NOT count as feedback, even on a row signed as the person. A comment with any other word around that line SHALL count.

A dated triage note (`Smistamento 10/12: …`) posted through the API under the person's name SHALL NOT count either. The same words typed in the app SHALL count, and so SHALL any other comment of the person posted through the API.

#### Scenario: the tags of the kickoff are found in the thread
- **GIVEN** a card whose thread carries comments of the person and of a guest, and a service line
- **WHEN** the agent reads it with `get_task` or `get_global_task`
- **THEN** every tag the kickoff asked for SHALL stand next to its comment, and no other line SHALL carry one

#### Scenario: the Discord thread link alone
- **GIVEN** a thread whose only comment signed as the person is the bare Discord thread line
- **WHEN** the kickoff is built
- **THEN** it SHALL ask for no tag

#### Scenario: a triage note posted through the API
- **GIVEN** a comment signed as the person, posted through the API, that opens with `Smistamento 10/12:`
- **WHEN** the card is read, started or delivered
- **THEN** it SHALL carry no tag and SHALL ask for no answer

> Tests: `server/mcp/board-tools.feedback-tags.test.ts`.
