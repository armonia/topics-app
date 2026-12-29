### Requirement: BROWSER-HISTORY-01 — The pages agents open are in the person's history, and said to be theirs

The pages agents open SHALL be found in the person's history and suggestions, each
saying an agent opened it. They SHALL weigh less than the person's own, SHALL NOT
change what the person's visits say, and SHALL be hidden everywhere by one choice that
is kept. The person's pages SHALL NOT be given to agents.

#### Scenario: a page the agent still shows
- **WHEN** the person picks it
- **THEN** they SHALL be taken to it, without loading it again

#### Scenario: a page the agent has left
- **WHEN** the person picks it
- **THEN** it SHALL open in their tab, on their own profile
