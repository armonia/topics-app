### Requirement: CHAT-TOOL-17 - A command is on screen while the model writes it, on the real API too

The API holds a tool's argument back until its value is complete unless the tool
is sent with `eager_input_streaming: true`: `bash` and `run_command` SHALL be sent
with it by every native loop. Without it the partial updates of CHAT-NTOOL-06 have
nothing to send (28/12: of 1,071 live commands, 828 had none and the other 243
had the whole command in the first one). The test double of the API SHALL hold
arguments back the same way.

- A `400` that names the field SHALL make the turn host ask again without it, for
  the life of the process: the command shows whole, and the turn goes on.
- A long argument SHALL be sent less often as it grows, 20 KB/s at most.
- While the call is being written, on every engine that announces it early, the
  row SHALL read «sta scrivendo il comando…», in the box itself while there is no
  character yet, and SHALL NOT say that the command is running.

#### Scenario: a long command is written

- **GIVEN** a native turn whose model takes 10 s to write one `bash`
- **WHEN** 4 s have passed since the row appeared
- **THEN** the row already shows the start of the command, and it grows

#### Scenario: a gateway that does not know the field

- **WHEN** the first request comes back `400` naming `eager_input_streaming`
- **THEN** the same request goes again without it, and the command runs
