### Requirement: CHANNELS-LATER-01 — What an agent brings after its job was closed still reaches the chat

A sub-agent can close more turns after the one that closed its job, because it
waits for work of its own. For 24 hours after the last wake read, the answer the
chat's agent writes to each new wake SHALL be delivered to the chat of the job,
by the same rules as an outcome and once per wake. An answer of silence SHALL
send nothing, and SHALL NOT hide words written to an earlier unread wake.
A job closed without a wake (its outcome was handed over by a round, or a line
stood in for it) SHALL be followed the same way, from the time it was closed.
Work the chat's agent launches while answering any wake of its jobs, whether the
job is running, finished or closed, SHALL be followed for the chat of that job,
also at night and also when the answer is silence. The same SHALL hold for the
work launched in the round a check at the end of a turn opens, or the end of
something the chat was waiting for, for the chat of the turn or job before it; a conversation a person opened in Topics stays there.
The words the agent writes when such a wait is over SHALL be delivered too, once,
unless it has already written in that chat since.
The words answered to a wake of a job still running, whose agent is already back
at work, SHALL be delivered the same way, once per wake. The job stays open, and
its outcome SHALL be delivered too, never taken for a copy of those words. Where
only an explicit send reaches the chat, they stay private.

#### Scenario: the outcome comes hours after the job was closed
- **GIVEN** a job closed by a turn that said it was still waiting for measures
- **WHEN** the agent comes back with the measures and the chat's agent answers it
- **THEN** that answer is sent to the thread that asked for the work, once

#### Scenario: the chat's agent stays silent
- **GIVEN** the same closed job
- **WHEN** the answer to a new wake is NO_REPLY
- **THEN** nothing is sent, and the wake is not read again

#### Scenario: a silent answer launches another agent
- **GIVEN** an agent that comes back in the middle of its job or after it was closed
- **WHEN** the chat's agent answers NO_REPLY and launches a new agent
- **THEN** the new agent is followed, and its outcome reaches the thread of the job

#### Scenario: a check at the end of the turn sends the agent back to work
- **GIVEN** a turn already answered, sent back to work by a check
- **WHEN** the agent launches a command in that round and, when it ends, another
- **THEN** both are followed, and the outcome reaches the thread of the turn

#### Scenario: a wait of the chat is over
- **GIVEN** a chat that was waiting for a pull request
- **WHEN** it is merged and the agent launches a command in that round
- **THEN** the command is followed, and its outcome reaches the same thread

#### Scenario: the agent speaks when a wait is over
- **GIVEN** a chat that was waiting for the checks of a pull request
- **WHEN** they end and the agent answers with words
- **THEN** those words are sent to the chat of the turn or job before it, once

#### Scenario: the wake of a finished command comes late
- **GIVEN** a command closed with a neutral line, because its wake had not come
- **WHEN** the wake comes and the chat's agent answers it with words
- **THEN** those words are sent to the chat of the command, once

#### Scenario: the job was closed without a wake
- **GIVEN** a job closed by a round, because the answer to its wake had broken
- **WHEN** the agent goes back to work and the chat's agent answers its new wake
- **THEN** that answer is sent to the chat of the job, once
- **AND** the broken wake, already handed over, is not said again

#### Scenario: the agent is back at work before anybody saw it stop
- **GIVEN** an agent that broke in the middle of its job
- **WHEN** the chat's agent puts it back to work and says so in its answer
- **THEN** that answer is sent to the chat of the job, once
- **AND** the outcome that comes later is sent as well
