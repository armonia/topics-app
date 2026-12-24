### Requirement: CHANNELS-UNTAGGED-01 — A message of the owner that no agent would take is not dropped for a missing tag

On Discord, a group rule that asks for the tag SHALL only make an agent leave a
message to another of our agents. When no other connected agent would take an
untagged message of the owner, exactly one of the agents stopped by the tag SHALL
take it: the owner of the channel, then the default account. Messages of other
people, messages that name or answer another person, and groups on other
platforms SHALL keep needing the tag.

#### Scenario: the owner writes in a thread where only Jarvis listens
- **GIVEN** a channel where Jarvis asks for the tag and no other agent is active
- **WHEN** the owner writes without the tag
- **THEN** Jarvis opens one turn for it

#### Scenario: another agent answers there
- **GIVEN** a channel where another agent takes untagged messages
- **WHEN** the owner writes without the tag
- **THEN** only that agent opens a turn

#### Scenario: the owner talks to a person
- **WHEN** the owner names or answers someone who is not one of our agents
- **THEN** no turn opens
