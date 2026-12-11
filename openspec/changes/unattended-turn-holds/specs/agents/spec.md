## ADDED Requirements

### Requirement: SUBAGENT-34 — A turn nobody opened waits for no person, in any form
The `unattended` mark of SUBAGENT-33 SHALL cover every way a turn can wait for a person,
not only `ask_user_question`, and every turn that continues a woken one. A goal or hook
nudge continues the turn before it: it SHALL be marked when that turn answered a wake
(the last user row that is neither steered nor a nudge carries the wake's mark), live and
after a restart, and SHALL NOT be marked after a person's turn. The one automatic resume
after our tool budget cut a turn continues that turn the same way: marked when the cut
turn was a wake's (or a nudge's that inherited the mark), not after a person's. On a marked turn a
permission request (the CLI's `approval_prompt` leg) that no rule or free mode already
allows SHALL answer `{cancelled: true}` with a reason, which the CLI reads as a deny,
instead of painting a panel and waiting up to its two-hour TTL. The confirmation before
`send_mail` or a `google_call` write SHALL be refused before anything is asked or
painted: nothing leaves, and the model is told to put what it wants to send in its reply.
A refusal is never an approval. A card's session is never marked (SUBAGENT-33), so its
thread keeps the question; a person's turn keeps its panels and confirmations.

#### Scenario: A goal nudge follows a woken turn and asks
- **GIVEN** a turn a sub-agent's result opened, ended with the goal still open
- **WHEN** the goal nudge opens the next turn and it calls `ask_user_question`
- **THEN** the leg answers `{cancelled: true}`, no panel is broadcast and the next agent message is accepted

#### Scenario: A goal nudge follows a person's turn and asks
- **GIVEN** a turn a person opened
- **WHEN** the goal nudge after it calls `ask_user_question`
- **THEN** the question stays pending and its panel is painted

#### Scenario: A woken CLI turn asks for a permission
- **WHEN** a woken turn's `approval_prompt` asks for a tool no rule allows
- **THEN** the leg answers `{cancelled: true}`, the CLI gets a deny with the reason, no panel is painted and the turn ends

#### Scenario: A woken turn sends a mail or writes to Google
- **WHEN** a woken turn calls `send_mail` or a `google_call` write
- **THEN** the route answers `{refused: true}` with the reason, nothing is sent or run, no confirmation is painted and the turn ends

#### Scenario: A person's turn sends a mail
- **WHEN** a turn a person opened calls `send_mail`
- **THEN** the confirmation waits on screen as before

#### Scenario: Our tool budget cuts a woken turn and the resume asks
- **GIVEN** a turn a wake opened (or a nudge after one), cut by our tool budget
- **WHEN** the one automatic resume opens the next turn and it calls `ask_user_question`
- **THEN** the leg answers `{cancelled: true}` and no panel is broadcast; after a person's turn the question stays pending

#### Scenario: A person retries a nudge that continued a woken turn
- **GIVEN** a woken turn, the goal nudge after it, and a person's Retry of that nudge (the same words, without the loop's field)
- **WHEN** the next goal nudge calls `ask_user_question`
- **THEN** the question stays pending and its panel is painted: the Retry's row carries `byPerson` and opens the person's turn

#### Scenario: A card's outcome or a mail wait is followed by a nudge or the budget resume
- **GIVEN** a turn opened by a card's outcome or by a mail wait (`cardOutcome`), whose row carries `wake: true`
- **WHEN** the goal nudge or the budget resume after it calls `ask_user_question`
- **THEN** the leg answers `{cancelled: true}`, no panel is broadcast and the next agent message is accepted

#### Scenario: The boot resumes a nudge that continued a woken turn
- **GIVEN** a woken turn and the goal nudge after it, cut by a restart
- **WHEN** the boot resume names the nudge's row (`resendOf`) and its turn calls `ask_user_question`
- **THEN** the walk goes past the nudge to the wake and the question is refused; after a person's turn it stays pending

#### Scenario: A person retries the budget resume after a woken turn
- **GIVEN** a woken turn, the budget resume after it (its row carries `tool-budget-resume`), and a person's Retry of that row (the same words, without the resume's fields)
- **WHEN** the next goal nudge calls `ask_user_question`
- **THEN** the question stays pending: the resume is told by its mark, never by its words, and the Retry's copy carries `byPerson`

#### Scenario: A boot resend spends no attempt
- **GIVEN** a woken turn and the goal nudge after it, resent at boot as a free probe (`ripresa: 0` with `resendOf`)
- **WHEN** its turn calls `ask_user_question`
- **THEN** the resend counts as the machine's (`resendOf`), the walk reaches the wake and the question is refused

#### Scenario: Two free probes in a row after a woken turn
- **GIVEN** a woken turn cut by a restart, resent at boot twice as a free probe (`ripresa: 0`, the API still down)
- **WHEN** the second probe's turn calls `ask_user_question`
- **THEN** the first probe's copy joined the chain, so the second names the wake again and its question is refused, and the free probes add up on one key (bounded by `MAX_FREE_PROBES`)

Rows written before this change carry no `byPerson` and no `tool-budget-resume` mark: a turn that straddles the update may read a person's Retry as the machine's, or a budget resume as a person's, once; accepted, no migration.
