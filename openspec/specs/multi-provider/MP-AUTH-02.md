### Requirement: MP-AUTH-02 — A secret is read when its source changes

The server SHALL hold the GitHub token in memory and hand it to its `gh` and git-network children as `GH_TOKEN`, never in arguments, on disk or in a log. It SHALL read it again only after GitHub refused it or after one hour. Claude credentials SHALL be read again only when the credential file or the login Keychain changed, after a refusal, or after one hour. With a locked Keychain the server SHALL NOT start `security` for them, SHALL NOT renew any Claude credential, whatever source it was read from, and SHALL keep the copy in memory, after a refusal or an hour too. Where the Keychain is not used, a credential file SHALL be renewed as usual. A Keychain item that cannot be read for any reason other than "not found" SHALL NOT be rewritten.

#### Scenario: Twenty calls in one minute
- **WHEN** twenty calls need the same secret and its source does not change
- **THEN** the secret is read once, and a 401 makes the server read it again.

#### Scenario: The Keychain locks while a copy is held
- **WHEN** the Keychain locks and the held pair reaches its renewal margin
- **THEN** no `security` process starts and no renewal is asked; the token is used until it expires.

#### Scenario: A process starts while the Keychain is locked
- **WHEN** it holds no copy and a credential file mirrors the pair of the Keychain
- **THEN** the token of the file is used until it expires and the pair is not renewed.
