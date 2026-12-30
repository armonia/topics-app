### Requirement: CHAT-REWRITE-01 — A report written again is shown once

When a `turn-end` hook asks for one more turn (HOOKS-04) and the reply to it
says the same report again, the chat SHALL draw only the new report: the old
one and the hook's service line SHALL leave the view, and the new report SHALL
take their place. The older wordings SHALL open from the new message's menu, in
order, each with the line of the hook that asked again, and SHALL close from the
same control. They SHALL open from their first line under that control, which
stays where it was pressed. No row SHALL be changed or deleted: this is how the chat reads
them, so it holds for chats written before, after a reload and in a forked chat.

**The report** of a reply is its last run of text blocks. What stands above it
(tool calls, reasoning, earlier text) was not rewritten and SHALL stay in view.

**Only the two texts decide**, never the words of the hook. With `shared` the
distinct words of four or more letters or digits that both reports hold, code
blocks left out, the new report replaces the old one only when both hold at
least 8 such words and either
- `shared` is at least 75% of the new one's words and 25% of the old one's
  (a condensed report), or
- `shared` is at least 60% of the new one's words and 40% of the old one's
  (a reworded report);

and every link, `MEDIA:` line and fenced code block of the old report is in the
new one as it was.

**In doubt, everything SHALL stay in view**: a hook that asked for other work, a
reply that only adds a line, an empty, failed or unfinished reply, a reply or
hook row with other branches to switch to. A row the person wrote SHALL never
be hidden: only a row carrying the `hook-nudge` mark can be.

The chat's find SHALL still reach the replaced text, and arriving on a result in
it SHALL open the older wordings. A jump, a pin or a divider anchored on a row
that is no longer drawn SHALL land on the message that carries it. Copy SHALL
copy the new report, and the Markdown export SHALL write the chat as it reads,
without the replaced reports and their hook lines. While the new reply is being
written both SHALL be visible: the chat decides when it is finished, and a
reader at the bottom SHALL not see the new report move when it does.

#### Scenario: a report the hook found too long

- **GIVEN** a reply with a report, a hook that asks to write it shorter, and a reply that says it again
- **WHEN** the chat is opened
- **THEN** only the new report is drawn, without the hook's line
- **AND** the message's menu shows the previous version and hides it again

#### Scenario: a hook that asks for other work

- **GIVEN** a report, a hook that asks for a retrospective, and a reply that does it
- **WHEN** the chat is opened
- **THEN** the report, the hook's line and the new reply are all drawn

#### Scenario: a find in the replaced text

- **GIVEN** a word that only the old report holds
- **WHEN** the chat's find arrives on it
- **THEN** the previous version opens on the new message
