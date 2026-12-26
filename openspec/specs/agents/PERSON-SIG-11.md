### Requirement: PERSON-SIG-11 - The public key sits in a file only root can write, and the phone approves it with its passkey

On macOS the server SHALL read the person's public key only from a root-owned file in a root-owned folder that no group or other user can write, never from the user's home, and SHALL accept only a P-256 key (64 raw bytes). No environment variable SHALL move that file, turn the anchor off or open the door when no key is registered. While a passkey is registered, registering a key, or replacing it without the old key's signature, SHALL need the approval of its fingerprint signed with a passkey (the phone is told of every request); the approval SHALL be a signature. With no passkey registered nobody could approve, so the request goes straight to the administrator prompt, and a prompt that is not confirmed answers 409 so the app does not ask again by itself. The install SHALL happen only behind the administrator prompt (Touch ID or the Mac password). An approval covers one fingerprint, once, for ten minutes. The old key's replace signature covers the new key, a time and a nonce, valid 60 seconds and once. No verification code is sent on this system. Only the root-owned file counts.

#### Scenario: A file that is not root's
- **GIVEN** a key file at the anchor path that is not root-owned and closed
- **WHEN** a reserved action is signed with it
- **THEN** the action answers 403

#### Scenario: Registration without approval
- **GIVEN** a registered passkey and no approval of the fingerprint
- **WHEN** a key is posted
- **THEN** the answer is 403, nothing is installed and the phone is asked about that fingerprint

#### Scenario: Approval without a signature
- **GIVEN** a paired device and no signature
- **WHEN** it approves a fingerprint
- **THEN** the answer is 403 and the administrator prompt does not open

#### Scenario: The first key
- **GIVEN** no key and no passkey
- **WHEN** the app posts its key and the person confirms the administrator prompt
- **THEN** the key is installed; if the prompt is not confirmed the answer is 409

#### Scenario: The prompts and the phone name the key
- **GIVEN** a key asks to be registered or the registered key changes
- **WHEN** the administrator prompt appears, or the change is observed
- **THEN** the prompt text carries the key's fingerprint and a web push to the paired phone names it, even with the app closed

The administrator prompt SHALL have a long time limit, so that typing the password never cuts an install and a prompt left open ends by itself; one prompt opens at a time and a temporary file is removed. The server SHALL say a key or a passkey is registered only after reading the file back.

#### Scenario: confirmed prompt, file not written
- **GIVEN** an administrator prompt that ends without the file being written
- **WHEN** the app registers its key
- **THEN** the answer is an error saying nothing was written

#### Accepted risk
Whoever holds the administrator password, or the unlocked phone with the passkey, is the person for this system. The prompts and the phone show the fingerprint and every change is notified: the person confirms only a request they made.
