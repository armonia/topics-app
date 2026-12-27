### Requirement: CHANNELS-CHECK-01 — A reply to the owner can be sent back before it leaves

When the data folder holds an executable `reply-check`, the final text of an
owner's turn SHALL be given to it, as JSON with `hook_event_name`
"channel-reply", `turn_id` and `text`, before it is sent. Exit 2 with a reason
on stderr SHALL hold the reply and give the agent one more round that carries
the reason. What leaves is what the agent sends in that round, or its final
text; if it stays silent the held reply SHALL leave. A missing file, any other
exit code or 20 seconds without an answer SHALL let the reply leave. Turns of
guests and scheduled jobs are not checked.

#### Scenario: the reply asks for something we already have
- **GIVEN** a check that refuses the final text of an owner's turn
- **WHEN** the turn ends
- **THEN** that text is not sent, the agent gets one round with the reason, and its new answer is sent

#### Scenario: the agent has nothing better
- **GIVEN** a held reply
- **WHEN** the extra round ends in NO_REPLY
- **THEN** the held reply is sent

#### Scenario: the check breaks
- **WHEN** the check exits with a code other than 2
- **THEN** the reply is sent as it is
