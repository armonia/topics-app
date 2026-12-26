### Requirement: PERSON-SIG-17 - Off macOS, where the person can be asked, the public key is the one an administrator installed

On Linux and Windows the server without Bun SHALL read the person's public key first from a copy only an administrator can write: on Linux `/etc/topics/person-key-<uid>.pub`, counted only when the file and its folder belong to root and no group or other user can write them; on Windows the value `person-key-<user>` under `HKLM\SOFTWARE\Topics`. A key found there SHALL be the only one, whatever the home file says.

Where the person can be asked, the key SHALL be installed there behind the administrator's prompt (`pkexec`, UAC), and the home file SHALL count for nothing: a key that sits only there verifies no signature. Until a key is installed, the interface mark alone SHALL NOT open a reserved action or a setting of the person's own, whether the home file is there, was deleted or was never written. `GET /api/person-key` SHALL answer `enrolled: false`, so the app registers its key again and the prompt appears. A prompt that is not confirmed SHALL answer 409.

The request the person confirms SHALL show the fingerprint of the key, so that a key another process asked to register first can be told apart. On Linux the command `pkexec` runs SHALL open with it, within the part of the command the polkit prompt shows. Where `pkexec` is older than polkit 123 its prompt names the program alone: no prompt SHALL open, and the 409 and the server log SHALL give the fingerprint and the command the person runs by hand. On Windows the UAC prompt cannot carry the text, so the elevated process SHALL show it in a dialog of its own and write only on a yes.

The person can be asked on Linux when the server is not root, has a graphical session, finds `pkexec` and finds a polkit agent running, judged once per process; on Windows when it runs in a session, not as a service. Where nobody can be asked, the key SHALL register in the home file as before (PERSON-SIG-04).

With nobody to ask and no key at all, the rule of PERSON-SIG-01 holds unchanged: the interface mark passes unless `TOPICS_REQUIRE_PERSON_SIGNATURE=1`.

A lost key is removed by the administrator, together with the home file: `sudo rm /etc/topics/person-key-$(id -u).pub ~/.topics/person-key.pub`.

#### Scenario: A process of the user writes its own key
- **GIVEN** a desktop where the person can be asked and a key of another process in the home file
- **WHEN** a reserved action is signed with it, or carries the interface mark alone
- **THEN** it answers 403

#### Scenario: No key installed yet
- **GIVEN** a desktop where the person can be asked, with no key in any file
- **WHEN** a reserved action carries the interface mark alone
- **THEN** it answers 403

#### Scenario: The request names the key
- **GIVEN** the same desktop
- **WHEN** a key is posted for registration
- **THEN** what the person is asked to confirm shows the fingerprint of that key

#### Scenario: The person confirms
- **GIVEN** the same desktop
- **WHEN** the app registers its key and the person confirms the administrator prompt
- **THEN** its signature passes, and writing the home file again changes nothing

#### Scenario: Nobody to ask
- **GIVEN** a headless server
- **WHEN** the app posts its key
- **THEN** it is registered in the home file and its signature passes
