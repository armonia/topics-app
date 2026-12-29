### Requirement: CHANNELS-LATE-01 — A silent address of Discord does not delay the messages, and a delay is said

Opening a connection to Discord, for a request, an attachment or the gateway, SHALL
move on to the next address of the same name when one does not answer, within a few
seconds. The wait for the answer to a request already sent SHALL have no ceiling of
its own: cutting it and sending again could post the same message twice. The health
check SHALL report the Discord messages of the last hour that entered more than 20
seconds after they were written.

#### Scenario: the first of two addresses is silent
- **GIVEN** a name with two addresses, where the first never opens
- **WHEN** the service sends a request
- **THEN** the second address answers it in less than 5 seconds

#### Scenario: Discord answers slowly
- **GIVEN** a request already sent, whose answer takes longer than the ceiling on opening
- **WHEN** the answer comes
- **THEN** the service receives it and does not send the request again

#### Scenario: messages enter late
- **GIVEN** a Discord message that entered 76 seconds after it was written
- **WHEN** the health check runs within the hour
- **THEN** it names the late messages instead of saying that all is well
