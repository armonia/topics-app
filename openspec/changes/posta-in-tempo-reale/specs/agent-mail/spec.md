## ADDED Requirements

### Requirement: MAIL-11 — On a PEC mailbox a sender criterion is a whole address
A mailbox declared `pec` serves senders of providers whose domains are shared by unrelated people. A wait or a rule on it SHALL be refused at save time when its sender criterion is only a domain.

#### Scenario: A shared domain is refused
- **WHEN** an agent waits on a PEC mailbox for the sender `example.test`
- **THEN** the wait is refused and nothing is written

#### Scenario: A whole address is accepted
- **WHEN** the criterion is `studio@example.test`
- **THEN** the wait is created

### Requirement: MAIL-12 — A certified envelope is vouched for only when its signature and its daticert agree
When the PEC adapter is given the file of trusted provider certificates, a certified envelope SHALL carry the `pec=pass` line only if its S/MIME signature verifies against that file and the `<mittente>` of its `daticert.xml` is the sender the envelope claims. Otherwise the message is still read, with no line vouching for the sender.

#### Scenario: A valid envelope
- **WHEN** the envelope is signed by a trusted provider and daticert names the claimed sender
- **THEN** the message carries `pec=pass`

#### Scenario: An altered envelope
- **WHEN** the signed content was changed after signing
- **THEN** the message carries no `pec=pass` line

#### Scenario: Another sender in daticert
- **WHEN** the signature is valid but daticert names a different sender than the display name
- **THEN** the message carries no `pec=pass` line

### Requirement: MAIL-13 — A rule can deliver a mail into the chat of a topic or Discord thread
A rule SHALL accept the action `chat` with a `topic` (a chat key, or the id of a Discord thread the bridge maps to a topic) and an optional `brief`. When a message matches, the server SHALL deliver one turn into that chat, once per message, with the headers as data and never the body; the `brief` is the owner's instruction from the rule, written outside the data. The action never sends mail. The thread id is resolved to its chat key when the rule is saved, not when a mail arrives, so a later change of the bridge map does not move a saved rule. The id is matched exactly against the thread (or the channel of a channel-only entry), never against a channel that merely contains the thread. A bare Discord id the bridge does not map is refused at save; any other text is kept as the chat key it was given.

#### Scenario: A thread id names the destination
- **WHEN** a rule has the action `chat` with the id of a mapped Discord thread and a brief
- **THEN** the matching mail produces one turn in the chat of that thread's topic, with the headers, the brief, and no body

#### Scenario: The table of client jobs becomes rules
- **WHEN** the table of client jobs is converted
- **THEN** each sender becomes a rule with a `chat` action, switched on or off by the job's active flag
