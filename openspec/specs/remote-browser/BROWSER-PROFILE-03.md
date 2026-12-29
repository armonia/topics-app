### Requirement: BROWSER-PROFILE-03 — The sign-ins of the old tabs are brought over once

At the first start with the shared profile, on macOS, the person's profile SHALL
receive the sign-ins of the stores each tab had. A site found in more than one store
SHALL come whole from the one used last there. No old store SHALL be changed or
removed. The list left behind SHALL name sites and counts, never a value.

#### Scenario: a site in two old stores
- **GIVEN** two old stores signed in to the same site
- **WHEN** the sign-ins are brought over
- **THEN** the profile SHALL have the cookies of the one used last, and only those

#### Scenario: a site the profile already has
- **THEN** its cookies SHALL be left as they are
