### Requirement: CHAT-AGENTMSG-04 — A message between sessions opens the exact message at its other end

The name in the header SHALL open the other session on the exact message: the
row it left from for one received, the row it became for one sent. Where that
row is not known the chat SHALL open. A destination that is archived SHALL say
so, and opening it SHALL reopen it; one that no longer exists SHALL say so and
SHALL offer no link. The object menu SHALL offer to open it, open it in a
window, copy its text, its link and its id.

#### Scenario: Both ways
- **GIVEN** a message chat A sent to chat B
- **WHEN** its name is clicked in B, and in A
- **THEN** A SHALL open on the turn that sent it, and B on the row it became

#### Scenario: Archived and gone
- **GIVEN** two messages, from a chat that is archived and from one that was deleted
- **WHEN** the chat draws them
- **THEN** the first SHALL say «archived» and reopen the chat, the second «no longer exists» with no link
