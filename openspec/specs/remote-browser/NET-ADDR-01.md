### Requirement: NET-ADDR-01 — An IPv4 address written inside IPv6 is judged as that IPv4 address

Every server guard that keeps a fetch or a screenshot away from this machine and the LAN SHALL judge an IPv4-mapped IPv6 address by the IPv4 address it contains, in every spelling, through one shared reading of the address. A public name SHALL NOT be mistaken for an IPv6 range because of its first letters.

#### Scenario: A screenshot asks for loopback inside IPv6
- **GIVEN** the Mac bridge is on
- **WHEN** it is asked to shoot `https://[::ffff:127.0.0.1]/`, in any spelling
- **THEN** the request is refused and no page is loaded

#### Scenario: Public addresses still pass
- **WHEN** the host is a public name, a public IPv4, or that IPv4 inside IPv6
- **THEN** the guard lets it through
