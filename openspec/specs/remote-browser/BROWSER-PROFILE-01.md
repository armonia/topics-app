### Requirement: BROWSER-PROFILE-01 — The person signs in once, for all their tabs

On the desktop, the tabs a person opens SHALL share one profile: cookies, storage
and cache. The pages agents open SHALL share another one. A tab that has a store of
its own from before SHALL keep it. A page whose owner is not known SHALL be on the
agents' profile.

#### Scenario: two tabs of the person
- **GIVEN** the person signed in to a site in one tab
- **WHEN** they open the site in a new tab
- **THEN** the new tab SHALL be signed in

#### Scenario: closing a tab
- **GIVEN** two tabs on the shared profile
- **WHEN** one of them closes, its cache is emptied, or the old stores are cleared away
- **THEN** the shared profile SHALL be left alone

#### Scenario: the app starts again
- **WHEN** the app is closed and started again
- **THEN** every sign-in SHALL be where it was
