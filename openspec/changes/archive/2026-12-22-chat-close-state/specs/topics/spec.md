## MODIFIED Requirements

### Requirement: TOPIC-DONE-01 - A chat that says it is done is archived

A topic SHALL be archived like any other archive when all of these hold: its last message is an assistant reply untouched for 30 minutes; somebody SAID it is done, either with `declare_close_state` and no message of the person after it, or with one of the phrases in `finishedSessionPhrases` (defaults built in, not negated) in that last message; its close verdict (CHAT-CLOSE-02) is `closable`, so nothing is pending; no work of the session is alive and its todo list has nothing open; and, when the install declares a `turn-end` hook (HOOKS-04) that runs on that chat, the turn the hook asked for after the chat said it is done is on record and ended well. That turn running, failed or missing SHALL hold the archive, and a failed or missing one SHALL be shown beside the button, which it does not block. A chat that is merely quiet SHALL get the button and SHALL NOT be archived. With the setting unset the built-in defaults SHALL apply, and with `off` nothing SHALL be archived, declared chats included.

#### Scenario: Only the quiet finished chat is archived
- **GIVEN** three open chats: one ended with the phrase 90 minutes ago, one where the user wrote after the phrase, one ended with it a minute ago
- **WHEN** the sweep runs
- **THEN** only the first SHALL be archived

#### Scenario: Said, but still waiting
- **GIVEN** a chat that ended with the phrase 90 minutes ago and has an open pull request wait, and a quiet chat that never said it is done
- **WHEN** the sweep runs
- **THEN** neither SHALL be archived

#### Scenario: The end-of-work turn of a hook
- **GIVEN** an install with a `turn-end` hook and a chat that said it is done
- **WHEN** the turn the hook asked for is still running, ended with an error, or never started
- **THEN** the chat SHALL stay open
- **WHEN** that turn ends well, or the install declares no such hook
- **THEN** the chat SHALL be archived after 30 quiet minutes
