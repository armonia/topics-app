### Requirement: CHANNEL-ROW-01 — A project's channels are rows among its chats

Each chat channel linked to a project SHALL be a row under it in the column, among the project's chats: same box, height, radius and trailing order, sorted and folded by the same rules. The service's mark SHALL be its one sign. The row SHALL carry the channel's name, the messages of other people since the person last read it, whether an agent is answering, and when something was last said. A project with a channel SHALL be in the column even with no chat open. A channel under a project the person cannot see SHALL not be there. No channel linked: no row and no invitation. Nothing on the row or in its menu SHALL write to the channel.

#### Scenario: none, one, twelve
- **GIVEN** three projects with no channel, one and twelve
- **WHEN** the column is open
- **THEN** the first shows its chats alone, the others one row per channel

#### Scenario: the service gone
- **GIVEN** a channel in the column
- **WHEN** the channel service stops answering
- **THEN** the row stays, with its name and last time, and says it is not connected
