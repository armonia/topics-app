### Requirement: AGENT-PERMIT-01 - A person's click lets one refused command run once

Outside `yolo` a shell command that cannot be undone is refused. An `ask_user_question` option MAY carry `approve_command`, the exact text of one command, and `approve_command_cwd`, the `cwd` of the call. Before the click the panel SHALL show both whole under the option. When the person picks the option, the server SHALL let that chat run that command, the same byte for byte and with the same declared `cwd`, ONCE and within an hour.

The text SHALL be the one of the question the server stored, never one the window sends. The option SHALL be picked by its whole label, alone with that label in a single-choice question of at most four options; typed words that are not exactly the label approve nothing. A text a person would not read whole at a glance SHALL NOT be approved: too long, over 20 lines, more than one empty line or eight spaces in a row, a space that is not the plain one, a character a panel does not draw. An answer SHALL approve a command only when the panel it comes from says it drew that very command on the option pressed: words typed in the chat, a channel, a notification, the thread of a card and a window that predates this rule only answer. Who is a person follows SCHED-16: with a key registered an unsigned answer SHALL answer 403 `person_only`, and an answer with an agent credential or with no interface mark SHALL approve nothing.

The permission SHALL live in the memory of the server only. A turn in another process SHALL spend it with the ticket the server gave that turn, which names the chat: no request grants one, and none names the chat it is for. A CLI's request SHALL spend it only for a call the chat's own turn has announced. A sub-agent SHALL NOT use the permission of its parent. A server that does not answer is a refusal.

The permission SHALL lift the refusal for what cannot be undone, and only when that is the one reason in the WHOLE command, whatever the order of its parts. It SHALL NOT lift: the other guards (signals, protected folders, the production checkout), a command the guard cannot read whole or that holds a variable, a relative path with no declared `cwd`, a deletion of the root, of a folder right under it, of anybody's home, of a folder above this one's or of anything in the production checkout, a write to a disk device. The refusal SHALL say how to ask, or that no yes would help.

A command that `ssh` runs on another machine SHALL be liftable too, judged whole by the same rules with what can be known from here: whole paths from the root only, never `/`, a folder right under it or anybody's home, never a pattern that picks inside one of these, never after a move or a link made over there. The line SHALL show it: one host, options that start nothing here, the command on the line. A command from stdin, no command, or an `ssh` behind the `ssh` SHALL stay refused.

#### Scenario: The person picks the option
- **GIVEN** a deletion that was refused, shown word for word on an option
- **WHEN** the person picks it
- **THEN** the chat runs it once, and a second run is refused

#### Scenario: Not what was approved
- **GIVEN** the same click
- **WHEN** one letter of the command changes, another chat or a sub-agent runs it, or an hour has passed
- **THEN** it is refused

#### Scenario: No click
- **GIVEN** the same question
- **WHEN** an agent answers it, the other option is picked, or the person types words that contain the label
- **THEN** nothing is approved

#### Scenario: Folders on another machine
- **GIVEN** an approved `ssh host 'rm -r …'` with four whole paths
- **WHEN** the chat runs it, then again, then with a fifth path, then on another host
- **THEN** the first runs and the others are refused

#### Scenario: A second operation behind the first
- **GIVEN** an approved command made of a forced push and then the deletion of the home
- **WHEN** the chat runs it
- **THEN** it is refused

**Known limits.** A turn that outlives a restart of the server cannot spend a permission until it ends. With no key registered and the protection switched off by the owner, the interface mark is the person, as for every other switch.

> Tests: `native/server-shared/src/server/command_permit.rs`, `native/turn-host/src/guards.rs`, `native/turn-host/src/permit.rs`, `native/server-native-agent/tests/command_permit.rs`, `native/server-chat-api/src/approvals/tests.rs`, `native/server-app/src/wire/command_permit_tests.rs`, `native/server-providers/src/openai/ask_user.rs`, `client/src/components/Chat/ToolInputForm.actions.test.tsx`
