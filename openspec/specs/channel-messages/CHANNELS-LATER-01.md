### Requirement: CHANNELS-LATER-01 — What an agent brings after its job was closed still reaches the chat

A sub-agent can close more turns after the one that closed its job, because it
waits for work of its own. For 24 hours after the last wake read, the answer the
chat's agent writes to each new wake SHALL be delivered to the chat of the job,
by the same rules as an outcome and once per wake. An answer of silence SHALL
send nothing, and SHALL NOT hide words written to an earlier unread wake.

#### Scenario: the outcome comes hours after the job was closed
- **GIVEN** a job closed by a turn that said it was still waiting for measures
- **WHEN** the agent comes back with the measures and the chat's agent answers it
- **THEN** that answer is sent to the thread that asked for the work, once

#### Scenario: the chat's agent stays silent
- **GIVEN** the same closed job
- **WHEN** the answer to a new wake is NO_REPLY
- **THEN** nothing is sent, and the wake is not read again
