## MODIFIED Requirements

### Requirement: TOPIC-DONE-01 - A chat that says it is done is archived

A topic SHALL be archived like any other archive when all of these hold: its last message is an assistant reply untouched for 30 minutes; somebody SAID it is done, either with `declare_close_state` or with one of the phrases in `finishedSessionPhrases` (defaults built in, not negated) in that last message, and nothing took it back (CHAT-CLOSE-02: no person, no wake, no other hook's turn, no failed turn, no question after it); its close verdict is `closable`, so nothing is pending; no work of the session is alive and its todo list has nothing open; and, when `turn-end` hooks run on that chat, the end-of-work turn is on record after the statement and ended well. That turn is the one asked for by a hook its owner declared `endOfWork` (HOOKS-04): with `turn-end` hooks and none declared so, no chat SHALL be archived by itself. A missing end-of-work turn SHALL be shown beside the button, which it does not block. A chat that is merely quiet SHALL NOT be archived. With the setting unset the built-in defaults SHALL apply, and with `off` nothing SHALL be archived, declared chats included.

#### Scenario: Only the quiet finished chat is archived
- **GIVEN** three open chats: one ended with the phrase 90 minutes ago, one where the user wrote after the phrase, one ended with it a minute ago
- **WHEN** the sweep runs
- **THEN** only the first SHALL be archived

#### Scenario: Said, but still waiting
- **GIVEN** a chat that ended with the phrase 90 minutes ago and has an open pull request wait, and a quiet chat that never said it is done
- **WHEN** the sweep runs
- **THEN** neither SHALL be archived

#### Scenario: The end-of-work turn of a hook
- **GIVEN** an install with a `turn-end` hook declared `endOfWork` and a chat that said it is done
- **WHEN** the turn that hook asked for is still running, ended with an error or never started, or only another hook's turn is on record
- **THEN** the chat SHALL stay open
- **WHEN** that turn ends well, or the install has no `turn-end` hook
- **THEN** the chat SHALL be archived after 30 quiet minutes

#### Scenario: Something came after the statement
- **GIVEN** a chat declared closable an hour ago, after which a person wrote from a channel, a wake brought news, a turn died or a question was left
- **WHEN** the sweep runs
- **THEN** it SHALL NOT be archived
