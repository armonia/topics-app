## Purpose

Unit tests with fake channels prove the logic of the channels service, not that a message really goes in and a
reply really comes out. The "Jarvis does not answer" outage had a different cause every time (gateway 503, router
blocking the host, DNS, quota). Synthetic probes send a marked message into a test chat with no real person, measure
the round trip, and raise an alarm with the cause read back from the failure.

### Requirement: PROBE-01 — A light probe proves routing and delivery without the model

A light probe SHALL inject a marked message from the configured probe sender into a configured test chat through the
normal receive path, SHALL be answered by the service itself without starting a turn, and SHALL be green when the
reply is sent by the transport. Its latency and outcome SHALL be stored in the probe history.

#### Scenario: everything on
- **GIVEN** a test chat and a probe sender in the settings, and a working transport
- **WHEN** a light probe runs
- **THEN** the reply goes out, the probe is green and one history row exists

### Requirement: PROBE-02 — A failed probe raises one alarm with the cause read from the failure

When the failures in a row of one target and kind reach the configured threshold, the service SHALL raise one alarm
(an entry in the owner's attention panel and a notification command, both from the settings) naming the cause:
network, WhatsApp session, Discord gateway, Topics down, quota, or no answer. A streak SHALL raise it once, an unsent
probe reply SHALL be revoked, and the first green probe after a streak SHALL send one recovery notice.

#### Scenario: transport switched off
- **GIVEN** a transport that refuses every send with a "not connected" error
- **WHEN** a light probe runs twice
- **THEN** exactly one alarm names the WhatsApp session, and after the transport is back one recovery notice follows

### Requirement: PROBE-03 — A full probe goes through a real turn

A full probe SHALL be an ordinary message that needs a turn, so Topics, the quota and the model are exercised, and
SHALL be green when any reply reaches the transport in the test chat.

#### Scenario: full probe answered
- **GIVEN** a working engine and transport
- **WHEN** a full probe runs
- **THEN** a reply is sent and the probe is green

### Requirement: PROBE-04 — Nothing about the probes is written in the code

The sender, the test chats, the intervals, the timeouts, the alarm threshold, the attention endpoint and the
notification command SHALL come from `probe.json` in the data folder; without that file no probe runs.

#### Scenario: no settings
- **GIVEN** no `probe.json`
- **WHEN** the service starts
- **THEN** no probe is sent
