### Requirement: RUSTSRV-02 - A server in front never turns a LAN caller into the owner

A caller from the local network that is not paired SHALL be refused, whether it
reaches the server directly or through a server in front of it.

#### Scenario: an unpaired device calls through a front that forwards over loopback
- **GIVEN** a front server that forwards every request from loopback
- **WHEN** an unpaired device on the local network asks for the topics
- **THEN** the contract SHALL turn red
