### Requirement: CHANNEL-ROW-01 — A project's channels are rows among its chats

Each chat channel linked to a project SHALL be a row under it in the column, together with the project's other channels and before its chats: same box, height, radius and trailing order, sorted by the same rule. Three channels SHALL be in sight; the others SHALL stand under one row, «N more channels», that unrolls them below itself and stays as it was left after a reload. A channel with something new, or the one being read, SHALL be in sight past the third. The row SHALL never hide one channel alone: with four, all four show. The service's mark SHALL be its one sign. The row SHALL carry the channel's name, whether other people wrote since the person last read it, whether an agent is answering, and when something was last said, with the signs of every row (LAYOUT-47). A project with a channel SHALL be in the column even with no chat open. A channel under a project the person cannot see SHALL not be there. No channel linked: no row and no invitation. Nothing on the row or in its menu SHALL write to the channel.

#### Scenario: none, one, twelve
- **GIVEN** three projects with no channel, one and twelve
- **WHEN** the column is open
- **THEN** the first shows its chats alone, the second its channel, the third three channels and «9 more channels»

#### Scenario: news in a folded channel
- **GIVEN** a project with twelve channels, nine of them folded
- **WHEN** a person writes in one of the nine
- **THEN** that channel comes first, with its count, and the last of the three goes under the row

#### Scenario: the service gone
- **GIVEN** a channel in the column
- **WHEN** the channel service stops answering
- **THEN** the row stays, with its name and last time, and says it is not connected

#### Scenario: a channel nobody had written in
- **GIVEN** a channel in the column with no name yet
- **WHEN** the first message arrives in it
- **THEN** the row takes its name at that reading, not at the end of the minute the names are kept
