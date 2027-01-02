### Requirement: SUBAGENT-45 — The result of a child that waits for something of its own does not wake its parent by itself
When a sub-agent closes a turn well and still waits for something of its own (an event or a pull request it asked to be woken for, a command of its own, a child of its own), its result SHALL stay owed to the parent and SHALL NOT open a turn there by itself. It SHALL reach the parent once, with the first of these:
- the next turn the parent opens for any other reason, a person's message or another wake: the model reads the result before the words of that turn, and its card is in the chat;
- the child's own delivery, a result while it waits for nothing any more: the parent gets both in one wake. A child that is over without another word SHALL have its result delivered then;
- twenty minutes.

A failure, a stop and a result that ends with a question SHALL wake the parent as before, and so SHALL every result of a child that waits for nothing. A turn that ends before its model speaks SHALL give the result back. The result SHALL survive a restart of the server.

#### Scenario: A child waits for the CI
- **GIVEN** a child that closes its turn saying it waits, with a wait of its own open
- **THEN** no turn opens in the parent's chat
- **WHEN** the wait fires, the child works again and delivers
- **THEN** the parent is woken once, with both results

#### Scenario: The person writes to the parent meanwhile
- **WHEN** a message opens a turn in the parent's chat
- **THEN** that turn's model reads the result too, and no wake follows for it
