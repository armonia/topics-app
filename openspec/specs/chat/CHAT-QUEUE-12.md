### Requirement: CHAT-QUEUE-12 — A hidden phone's queue goes to the server

When the app is hidden on a touch device, the messages waiting for a chat SHALL
go to the server's line with `deliverWhenIdle` and `handedOver`, under the key
they would have left with, so the turn's end sends them with the app suspended.
The device SHALL keep its copy, written before the request, until it reads the
row or the server says the message was taken. Only an explicit refusal SHALL
make it an ordinary waiting message again: a request with no answer may have
arrived, so the copy stays marked and its outcome is asked under the same key,
and sent again only once the device has heard the state of the chat's turns.
While such a message is unconfirmed, nothing written after it SHALL leave, by
the queue, by a direct send or by another hand over, and the device SHALL NOT
say it is on the server. A queue a Stop holds, one behind
a question for the person, and a slash command with what follows it SHALL stay
on the device. A person's Stop, from any device, SHALL take what was handed over
out of the line unsent and answer `held` for it: the device holds it like the
rest of its queue. That answer SHALL survive a server restart, and the device
SHALL write down a Stop it hears while a message is on the server. «Send now»
SHALL give the running turn what was handed over before anything written after
it, or send nothing.

#### Scenario: the phone is put away
- **GIVEN** a message queued on a phone while a turn runs
- **WHEN** the app is hidden and the turn ends
- **THEN** the chat gets the message once, with the app still hidden

#### Scenario: the phone comes back
- **WHEN** the app is shown again after that
- **THEN** no queued copy is left

#### Scenario: Stop from another device
- **GIVEN** a message handed over and a running turn
- **WHEN** the person stops the turn elsewhere
- **THEN** the message is not sent, and the phone shows it queued and held

#### Scenario: the Stop is asked about after a restart
- **GIVEN** a handed-over message a Stop gave back
- **WHEN** the server restarts and the phone, closed meanwhile, is opened
- **THEN** the message is not sent

#### Scenario: the answer is lost
- **GIVEN** the server accepted a handed-over message and its answer did not arrive
- **THEN** the phone cannot edit or remove the copy, and the chat gets it once

#### Scenario: the hand over never arrived
- **GIVEN** a message handed over without network and a second one written after it
- **WHEN** the network comes back with the turn over
- **THEN** the chat gets the first before the second

#### Scenario: send now on a second message
- **GIVEN** a handed-over message and another queued after it
- **WHEN** the person presses «send now»
- **THEN** the running turn reads the handed one first
