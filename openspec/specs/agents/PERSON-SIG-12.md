### Requirement: PERSON-SIG-12 - The phone signs with a passkey and the oks on cards ask for nothing

Behind the root anchor (macOS) a paired phone's cookie SHALL NOT open the actions that widen the agents' permissions. The phone's PWA SHALL sign them with a passkey (WebAuthn ES256 with user verification, Face ID or Touch ID), sent in `X-Topics-Passkey` over the same payload and nonce store as the Mac key, with a challenge that covers one request only. The server SHALL keep only the passkeys' public keys, in a root-owned file next to the Mac key's, written behind the administrator prompt that names the passkey's fingerprint, and SHALL ignore a file the user owns. A paired phone only asks to register: without the person's signature (the Mac key or a registered passkey) or an approval the Mac app signed for that fingerprint, the answer is 403 `awaiting_approval` and the administrator prompt SHALL NOT open. The fingerprint covers credential id, public key and relying party. The authenticator's signature counter is not checked: synced platform passkeys always report 0, and a replay is stopped by the single-use nonce. The oks on cards (the sight-ok, an answer naming cards) SHALL ask for no signature from a request with no agent credential. A refusal on a reserved action SHALL carry, when the installation has a relay address and a relay identity, a link to open the PWA through the installation's own door (`/i/<relayId>`), and no link otherwise: the bare relay address answers 404 to a phone that never came in. No address is written in the code.

#### Scenario: A cookie alone is not the person
- **GIVEN** the root anchor is on and a paired phone
- **WHEN** it sends a reserved action with its cookie and no passkey assertion
- **THEN** the answer is 403

#### Scenario: The passkey signs one request
- **GIVEN** a passkey registered in the root-owned file
- **WHEN** the PWA sends an assertion over a request
- **THEN** it passes once; the same assertion on another path, without user verification, stale or from another origin is refused

#### Scenario: A file written by the user
- **GIVEN** a process of the user writes a passkey file
- **WHEN** it signs with that passkey
- **THEN** the action is refused

#### Scenario: Registering needs the Mac
- **GIVEN** an agent, or a paired phone while the person does not confirm the administrator prompt
- **WHEN** a passkey is posted
- **THEN** the answer is 403 and nothing is installed

#### Scenario: A passkey without approval
- **GIVEN** a paired device and no approval from the Mac
- **WHEN** it posts a passkey
- **THEN** the answer is 403 and the administrator prompt never opens

#### Scenario: An ok on a card
- **GIVEN** a card in review
- **WHEN** the person's screen writes the ok with no signature
- **THEN** it is saved; an agent credential still gets 403

#### Scenario: The link of a refusal opens on a new phone
- **GIVEN** an installation with a relay address and a relay identity
- **WHEN** a reserved action is refused with `person_only`
- **THEN** the answer carries `<relay address>/i/<relayId>`; with no relay, no identity or no licence for the relay it carries no link
