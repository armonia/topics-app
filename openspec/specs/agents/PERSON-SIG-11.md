### Requirement: PERSON-SIG-11 - The public key sits in a file only root can write, and the phone approves it with its passkey

On macOS the server SHALL read the person's public key only from a root-owned file in a root-owned folder that no group or other user can write, never from the user's home, and SHALL accept only a P-256 key (64 raw bytes). No environment variable SHALL move that file, turn the anchor off or open the door when no key is registered. While a passkey is registered, registering a key, or replacing it without the old key's signature, SHALL need the approval of its fingerprint signed with a passkey (the phone is told of every request); a device cookie SHALL NOT approve. With no passkey registered nobody could approve, so the request goes straight to the administrator prompt, and a prompt that is not confirmed answers 409 so the app does not ask again by itself. The install SHALL happen only behind the administrator prompt (Touch ID or the Mac password). An approval covers one fingerprint, once, for ten minutes. The old key's replace signature covers the new key, a time and a nonce, valid 60 seconds and once. No verification code is sent on this system. A file written by the user's own process, of any curve, SHALL NOT count.

#### Scenario: An agent writes its own key where the server looks
- **GIVEN** a process of the same user writes its P-256 or Ed25519 key at the anchor path
- **WHEN** it signs a reserved action with it
- **THEN** the action answers 403

#### Scenario: An agent posts its own key
- **GIVEN** a registered passkey and no approval of its fingerprint
- **WHEN** it posts its public key, with any header and any environment
- **THEN** the answer is 403, nothing is installed and the phone is asked about that fingerprint

#### Scenario: A device row written by hand
- **GIVEN** a row added by hand to the devices table
- **WHEN** its cookie and the interface mark approve a fingerprint
- **THEN** the answer is 403 and the administrator prompt never opens

#### Scenario: The first key
- **GIVEN** no key and no passkey
- **WHEN** the app posts its key and the person confirms the administrator prompt
- **THEN** the key is installed; if the prompt is not confirmed the answer is 409

#### Scenario: The prompts and the phone name the key
- **GIVEN** a key asks to be registered or the registered key changes
- **WHEN** the administrator prompt appears, or the change is observed
- **THEN** the prompt text carries the key's fingerprint and a web push to the paired phone names it, even with the app closed

The install behind the administrator prompt SHALL NOT have a time limit, which would also count the wait for the password; it SHALL open one prompt at a time and remove the temporary file of a cut attempt. The server SHALL say a key or a passkey is registered only after reading the file back.

#### Scenario: confirmed prompt, file not written
- **GIVEN** an administrator prompt that ends without the file being written
- **WHEN** the app registers its key
- **THEN** the answer is an error saying nothing was written

#### Accepted risk
A process that can read the user's own files and runs as the user can still wait for the person's real approval and race it with another key only if the person approves a fingerprint they did not see; the phone and the admin prompt both show the fingerprint, and the person is told by push of every change. Whoever holds the administrator password, or the unlocked phone holding the passkey, is the person for this system. With no passkey registered, any process can make the administrator prompt appear with its own key: the prompt names the fingerprint and only the person can confirm it.
