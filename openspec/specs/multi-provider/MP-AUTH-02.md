### Requirement: MP-AUTH-02 — A secret is read when its source changes

The server SHALL hold the GitHub token in memory and hand it to its `gh` and git-network children as `GH_TOKEN`, never in arguments, on disk or in a log. It SHALL read it again only after GitHub refused it or after one hour. Claude credentials SHALL be read again only when the credential file or the login Keychain changed, after a refusal, or after one hour. With a locked Keychain the server SHALL NOT start `security` for them, SHALL NOT renew the pair read from it, and SHALL keep the copy in memory. A Keychain item that cannot be read for any reason other than "not found" SHALL NOT be rewritten.

#### Scenario: Twenty calls in one minute
- **WHEN** twenty calls need the same secret and its source does not change
- **THEN** the secret is read once, and a 401 makes the server read it again.

#### Scenario: The Keychain locks while a copy is held
- **WHEN** the Keychain locks and the held pair reaches its renewal margin
- **THEN** no `security` process starts and no renewal is asked; the token is used until it expires.
