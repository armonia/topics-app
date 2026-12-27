### Requirement: PERSON-SIG-17 - With a key registered, only the person starts the subscription checkout

With a key registered, `POST /api/billing/checkout` SHALL pass only for the person (PERSON-SIG-01..03: the interface mark with their signature or their passkey, or the server's own call, and never with an agent credential); otherwise it SHALL answer 403 `person_only` and SHALL NOT ask the payment provider for anything. The app's subscribe click SHALL carry the interface mark and `personGesture` (PERSON-GESTURE-01), so it is signed and retried. With no key registered nothing SHALL be asked, on any system and also with `TOPICS_REQUIRE_PERSON_SIGNATURE=1`.

Only the payment that goes through this server is covered: a payment an agent makes from a browser or a terminal does not pass through Topics, and the signature does not stop it.

#### Scenario: Unsigned checkout with a key
- **GIVEN** a registered key
- **WHEN** the checkout is asked with no signature, with the interface mark or without it
- **THEN** it answers 403 `person_only` and the provider is not called

#### Scenario: Signed checkout
- **GIVEN** a registered key
- **WHEN** the checkout carries the interface mark and is signed with that key
- **THEN** the checkout opens

#### Scenario: No key
- **GIVEN** no registered key
- **WHEN** the checkout is asked with no signature
- **THEN** it opens, as it did before this requirement
