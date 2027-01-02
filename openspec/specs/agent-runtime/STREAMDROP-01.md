### Requirement: STREAMDROP-01 - An answer cut by a dropped connection goes on by itself

When the connection to the model drops after part of an answer was streamed, the native turn
SHALL ask the model to continue from the text already out, instead of ending with an error. The
text already out SHALL stay, once, on screen and in the saved message. A drop before any content
SHALL stay a plain retry of the same request.

#### Scenario: Cut after two hundred characters
- **GIVEN** an answer whose connection closes after 200 characters
- **THEN** the turn SHALL end normally, and the saved message SHALL hold the whole answer with no piece missing or repeated

#### Scenario: Cut before the first word
- **GIVEN** a connection that closes before any content
- **THEN** the same request SHALL be sent again

### Requirement: STREAMDROP-02 - A drop never runs a tool twice

Calls that already ran SHALL stay in the conversation with their results. A call cut while the
model was writing it SHALL NOT run nor go back to the model: it is closed on screen and asked
again. Reasoning of the cut round SHALL NOT go back either, since its signature may be missing.

#### Scenario: Cut after a tool ran
- **GIVEN** a tool that ran, then an answer cut halfway
- **THEN** the tool SHALL have run once when the turn ends

#### Scenario: Cut inside a call
- **GIVEN** a round cut inside the arguments of a call
- **THEN** the next request SHALL carry neither that call nor that reasoning, and the call the model makes again SHALL run once

### Requirement: STREAMDROP-03 - Few attempts, growing waits, and the Stop wins

The turn SHALL wait before each resume, longer each time. At the third drop in a row it SHALL end
with the error of the connection. A round that completes SHALL start the count again. A Stop
during the wait SHALL end the turn at once.

#### Scenario: Three drops in a row
- **GIVEN** three answers in a row cut halfway
- **THEN** the turn SHALL end with `stream dropped`, after three requests and no more

#### Scenario: Stop during the wait
- **GIVEN** a turn waiting to go on after a drop
- **WHEN** the person presses Stop
- **THEN** the turn SHALL end as cancelled and send no other request
