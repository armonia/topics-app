### Requirement: CHAT-QUEUE-12 — A hidden phone's queue goes to the server

When the app is hidden on a touch device, the messages waiting for a chat SHALL
go to the server's line with `deliverWhenIdle` and `handedOver`, under the key
they would have left with, so the turn's end sends them with the app suspended.
The device SHALL keep its copy, written before the request, until it reads the
row or the server says the message was taken; a request that was refused or did
not arrive leaves an ordinary waiting message. A queue a Stop holds, one behind
a question for the person, and a slash command with what follows it SHALL stay
on the device. A person's Stop, from any device, SHALL take what was handed over
out of the line unsent and answer `held` for it: the device holds it like the
rest of its queue.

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
