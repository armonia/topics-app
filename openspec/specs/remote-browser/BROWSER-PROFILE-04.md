### Requirement: BROWSER-PROFILE-04 — A tab can be kept separate

A tab SHALL be able to leave the shared profile for a store of its own, so that a
second account of the same site can be used in it. It SHALL start with no sign-in and
SHALL stay separate after a restart.

#### Scenario: a second account
- **GIVEN** the person is signed in to a site
- **WHEN** they keep a tab separate and sign in there with another account
- **THEN** the other tabs SHALL still have the first one
