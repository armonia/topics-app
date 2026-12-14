## ADDED Requirements

### Requirement: MAIL-11 — On a PEC mailbox a sender criterion is a whole address
A mailbox declared `pec` serves senders of providers whose domains are shared by unrelated people. A wait or a rule on it SHALL be refused at save time when its sender criterion is only a domain.

#### Scenario: A shared domain is refused
- **WHEN** an agent waits on a PEC mailbox for the sender `pec-shared.test`
- **THEN** the wait is refused and nothing is written

#### Scenario: A whole address is accepted
- **WHEN** the criterion is `studio@pec-shared.test`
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
