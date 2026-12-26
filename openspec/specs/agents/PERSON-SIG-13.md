### Requirement: PERSON-SIG-13 - A key of small order is not a key

The server SHALL refuse an Ed25519 public key of small order, in every encoding, both when it is registered and when it verifies a signature: one fixed signature passes against such a key for any request.

#### Scenario: Registering a weak key
- **WHEN** a 32-byte key of small order is posted
- **THEN** the answer is 400 and nothing is written

#### Scenario: A weak key already in the file
- **GIVEN** the key file holds a key of small order
- **WHEN** a request carries the fixed signature
- **THEN** it is not the person's
