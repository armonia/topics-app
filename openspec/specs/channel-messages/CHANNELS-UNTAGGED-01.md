### Requirement: CHANNELS-UNTAGGED-01 — A message of the owner in a chat bound to an agent is not dropped for a missing tag

On Discord, in a chat that the configuration binds to one precise agent account, a
group rule that asks for the tag SHALL only make an agent leave a message to another
of our agents. When no other connected agent would take an untagged message of the
owner there, exactly one of the agents stopped by the tag SHALL take it: the owner of
the chat, then the default account. In a chat bound to no agent the tag separates the
agents from the people and SHALL keep being needed. Messages of other people,
messages that name or answer someone who is not one of our agents, messages for a
role that is not ours or for everyone, and groups on other platforms SHALL keep
needing the tag.

#### Scenario: the owner writes in a bound chat where only one agent listens
- **GIVEN** a chat bound to an agent that is off, where another agent asks for the tag
- **WHEN** the owner writes without the tag
- **THEN** the agent that listens opens one turn for it

#### Scenario: another agent answers there
- **GIVEN** a chat where another agent takes untagged messages
- **WHEN** the owner writes without the tag
- **THEN** only that agent opens a turn

#### Scenario: the chat is bound to no agent
- **GIVEN** a chat that no agent account is bound to, where the agent asks for the tag
- **WHEN** the owner writes without the tag
- **THEN** no turn opens

#### Scenario: the owner answers an agent of ours that is off
- **GIVEN** a bound chat where that agent is off and another one asks for the tag
- **WHEN** the owner answers an old message of the agent that is off
- **THEN** the other agent opens one turn for it

#### Scenario: the owner talks to people
- **WHEN** the owner names or answers someone who is not one of our agents, or writes to a role that is not ours or to everyone
- **THEN** no turn opens
