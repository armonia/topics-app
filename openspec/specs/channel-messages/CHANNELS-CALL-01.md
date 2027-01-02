### Requirement: CHANNELS-CALL-01 — An incoming call that was not answered says why

For each incoming call the channels service SHALL write in the call registry
which kind of offer it was and, until the call is open, the signals that closed
it and from which role. When the service tries to answer, the registry SHALL
also say whether it was answered, with the milliseconds. It SHALL NOT write a
number or a name in these lines.

#### Scenario: a call lost while answering
- **GIVEN** an offer seen by the service and not open yet
- **WHEN** another device of the same account refuses it
- **THEN** the registry has the offer with its kind, then the refusal with the role that sent it

#### Scenario: a call started from a group chat
- **GIVEN** an offer that names a group chat
- **WHEN** the service leaves it out
- **THEN** the service log says that it was left out because it came from a group chat
