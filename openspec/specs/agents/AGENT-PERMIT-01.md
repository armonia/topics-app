### Requirement: AGENT-PERMIT-01 - A person's click lets one refused command run once

Outside `yolo` a shell command that cannot be undone is refused. An `ask_user_question` option MAY carry `approve_command`, the exact text of one command, and `approve_command_cwd`, the `cwd` of the call. Before the click the panel SHALL show both whole under the option. When the person picks the option, the server SHALL let that chat run that command, the same byte for byte and with the same declared `cwd`, ONCE and within an hour.

The text SHALL be the one of the question the server stored, never one the window sends. The option SHALL be picked by its whole label, alone with that label in a single-choice question of at most four options; typed words that are not exactly the label approve nothing. A text a person would not read whole at a glance SHALL NOT be approved: too long, over 20 lines, more than one empty line or eight spaces in a row, any character that is not printable ASCII, a new line or an accented Latin letter in one piece: no mark on its own, no other alphabet, no symbol. An answer SHALL approve a command only when the panel it comes from says it drew that very command on the option pressed: words typed in the chat, a channel, a notification, the thread of a card and a window that predates this rule only answer.

The answer SHALL carry the person's own signature over that very request, good for one reading: by the key an administrator installed, or by a passkey. Nothing SHALL stand in for it: not the interface mark, not a missing key, not the protection switched off by the owner, not a key left in the home folder, which an agent can write. This is stricter than SCHED-16, which the scheduled jobs of the same option keep. When some device can sign, an unsigned approval SHALL answer 403 `person_only` and deliver nothing, and the panel signs and sends it again. No answer SHALL be lost for want of a signature: where none can be given the answer arrives, approves nothing, and says so to the person and to the model; when the person refuses to sign, the panel keeps the answer, and can send it without approving. A panel on a device that cannot sign SHALL say so under the command BEFORE the click, with what to do, and SHALL NOT open the offer to register a key.

The permission SHALL live in the memory of the server only. A turn in another process SHALL spend it with the ticket the server gave that turn, which names the chat: no request grants one, and none names the chat it is for. A CLI's request SHALL spend it only for a call the chat's own turn has announced. A sub-agent SHALL NOT use the permission of its parent. A server that does not answer is a refusal.

The permission SHALL lift the refusal for what cannot be undone, and only when that is the one reason in the WHOLE command, whatever the order of its parts. It SHALL NOT lift: the other guards (signals, protected folders, the production checkout), a command the guard cannot read whole or that holds a variable, a relative path with no declared `cwd`, a deletion of the root, of a folder right under it, of anybody's home, of a folder above this one's or of anything in the production checkout, a write to a disk device. The refusal SHALL say how to ask, or that no yes would help.

What is read SHALL be what runs. Every folder of a path SHALL be where it is written: a link among them, also one made after the click, is a refusal, with `/private` and `/System/Volumes/Data` in front of a path the only exceptions. A `git` SHALL say its folder, with `git -C /path` or with the declared `cwd`, which the panel shows and the run repeats. A command that moves or links something and then deletes SHALL NOT be lifted either, nor one that changes folder on the way: a `cd` can fail, and what follows runs elsewhere.

A command that `ssh` runs on another machine SHALL be liftable too, judged whole by the same rules with what can be known from here: whole paths from the root only, never `/`, a folder right under it or anybody's home, never a pattern that picks inside one of these, never after a move or a link made over there. The line SHALL show it: one host, options that start nothing here, the command on the line. A command from stdin, no command, an `ssh` behind the `ssh`, or anything else on the line besides that one `ssh` SHALL stay refused. Whatever the host is called, its paths SHALL NOT reach the production checkout, what is inside it or the folders above it, in any case of its letters: the other machine may be this one.

Where it lands is written in the person's configuration, so the server SHALL read it with `ssh -G` and the options of the command, within five seconds, while the question waits. The panel SHALL show under the command the real host, the user and the port. The server SHALL keep the whole answer it read first, and approve that one only when the signed answer names the host, the user and the port the panel drew and they are the same. When the command runs it SHALL read again and compare the whole answer: any difference is a refusal. It SHALL refuse, and say why on the panel, a configuration with a `ProxyCommand`, a `ProxyJump`, a `KnownHostsCommand`, a permitted `LocalCommand` or a `ControlPath`, whose open connection goes where it was opened to (`-o ControlPath=none` on the line is fine), and one that cannot be read.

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

#### Scenario: The configuration of ssh changed
- **GIVEN** an approved `ssh box 'rm -r …'`, with the host read on the panel
- **WHEN** any line of what `ssh -G` answers changes before the run
- **THEN** it is refused

#### Scenario: Nobody signed
- **GIVEN** no key registered, or the protection switched off by the owner
- **WHEN** a local process answers with the mark of the interface
- **THEN** the answer arrives and nothing is approved

#### Scenario: A device that cannot sign
- **GIVEN** a passkey on the phone only
- **WHEN** the person answers from the app of the computer
- **THEN** the panel had said that the command stays blocked, and the answer arrives

#### Scenario: A second operation behind the first
- **GIVEN** an approved command made of a forced push and then the deletion of the home
- **WHEN** the chat runs it
- **THEN** it is refused

**Known limits.** The links are looked at right before the run, not during it: a folder swapped for a link in the instant between the two is followed, and what is inside a folder is whatever is there then. The same instant exists for the configuration of `ssh`. The name of a host is resolved when it connects, and the server asks the `ssh` of its own PATH: who answers for that name, or another program called `ssh` for the chat, is not seen here. A turn that outlives a restart of the server cannot spend a permission until it ends. With no key and no passkey registered no command can be approved: the passkey of the phone is enough, and registering it does not switch the protection back on. Off macOS passkeys are not kept, so there only a key installed by an administrator approves.

> Tests: `native/server-shared/src/server/command_permit.rs`, `native/server-shared/src/server/ssh_landing.rs`, `native/turn-host/src/guards.rs`, `native/turn-host/src/rm_targets.rs`, `native/server-native-agent/src/guard/rm_targets.rs`, `native/turn-host/src/permit.rs`, `native/server-native-agent/tests/command_permit.rs`, `native/server-chat-api/src/approvals/tests.rs`, `native/server-app/src/wire/command_permit_tests.rs`, `native/server-providers/src/openai/ask_user.rs`, `client/src/components/Chat/ToolInputForm.actions.test.tsx`, `client/src/lib/shell/passkey.test.ts`, `client/src/lib/shell/net.person-signature.test.ts`
