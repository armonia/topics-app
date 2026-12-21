### Requirement: PERSON-SIG-11 - The public key sits in a file only root can write, and the phone approves it

On macOS the server SHALL read the person's public key only from a root-owned file in a root-owned folder that no group or other user can write, never from the user's home, and SHALL accept only a P-256 key (64 raw bytes). No environment variable SHALL move that file, turn the anchor off or open the door when no key is registered. Registering a key, or replacing it without the old key's signature, SHALL need the approval of its fingerprint by a paired owner device (the phone is told of every request), and the install SHALL happen only behind the administrator prompt (Touch ID or the Mac password). An approval covers one fingerprint, once, for ten minutes. The old key's replace signature covers the new key, a time and a nonce, valid 60 seconds and once. No verification code is sent on this system. A file written by the user's own process, of any curve, SHALL NOT count.

#### Scenario: An agent writes its own key where the server looks
- **GIVEN** a process of the same user writes its P-256 or Ed25519 key at the anchor path
- **WHEN** it signs a reserved action with it
- **THEN** the action answers 403

#### Scenario: An agent posts its own key
- **GIVEN** no phone approval for its fingerprint
- **WHEN** it posts its public key, with any header and any environment
- **THEN** the answer is 403, nothing is installed and the phone is asked about that fingerprint

#### Scenario: The prompts and the phone name the key
- **GIVEN** a key asks to be registered or the registered key changes
- **WHEN** the administrator prompt appears, or the change is observed
- **THEN** the prompt text carries the key's fingerprint and a web push to the paired phone names it, even with the app closed

#### Accepted risk
A process that can read the user's own files and runs as the user can still wait for the person's real approval and race it with another key only if the person approves a fingerprint they did not see; the phone and the admin prompt both show the fingerprint, and the person is told by push of every change. Whoever holds the administrator password, or the unlocked paired phone, is the person for this system.
