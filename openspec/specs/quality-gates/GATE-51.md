### Requirement: GATE-51 - Rust code nobody reaches, and a question nobody answers, turn the CI red

`check:rust-callers` SHALL fail on a public function of the Rust server that no program of a person reaches, and on an empty hook: a function of a trait that reached code asks, and whose answer in the product can only be "no" or "nothing", because it is the standard one nobody replaces or because every implementation writes it empty. Each one is wired, or removed, or written with its reason in `scripts/check/rust-callers.allowed.json` or `scripts/check/rust-hooks.allowed.json`. An entry that is reached or answered again SHALL leave its list. What was lost with the Bun server and is not rebuilt yet SHALL be in a group whose reason starts with "Missing".

#### Scenario: A question nobody wired
- **GIVEN** a trait function that answers `false` on its own, asked by the dispatcher, and a product host that does not write it
- **WHEN** the check runs
- **THEN** it fails and names the function, its file and its line

#### Scenario: An answer written empty
- **GIVEN** the same function, which the product host writes as `None`
- **WHEN** the check runs
- **THEN** it fails the same way, unless a reason is written for it

#### Scenario: Two traits of one name
- **GIVEN** two crates that each declare a trait `Host`, one of them answered
- **WHEN** the check runs
- **THEN** only the unanswered one is named
