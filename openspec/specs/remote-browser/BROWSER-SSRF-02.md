### Requirement: BROWSER-SSRF-02 — The bridge screenshot browser connects only to public addresses it checked

The browser that takes the bridge screenshot SHALL reach the network only through a guard of its own that resolves each name, refuses it when any of its addresses is private or loopback, and connects to an address it checked. This SHALL hold for every redirect and subresource.

#### Scenario: A redirect from a public address to loopback
- **WHEN** a public https page answers 302 towards a loopback address
- **THEN** no request reaches that address

#### Scenario: A public name that resolves to a private address
- **WHEN** the requested name resolves to a private address
- **THEN** the shot fails, nothing is dialled and no image is written
