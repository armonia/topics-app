### Requirement: JOBQUOTA-01 — The core quota only tightens cargo's own `build.jobs`

`CARGO_BUILD_JOBS` outranks cargo's config, so the core quota of a card SHALL
never raise cargo above the `build.jobs` the machine or the project states. The
`cargo` and `make` shims SHALL export the lower of the live quota and
`build.jobs`, read from the nearest `.cargo/config[.toml]` above the current
directory and otherwise from `CARGO_HOME`. The environment frozen at launch
SHALL be capped by the config of `CARGO_HOME`. With no `build.jobs`, cargo SHALL
receive the quota. `MAKEFLAGS` SHALL keep the quota. A negative value or an
inline table is not read, and the quota applies.

#### Scenario: a machine capped at 4 and a quota of 11
- **GIVEN** `build.jobs = 4` in the config of `CARGO_HOME` and a quota of 11
- **WHEN** the card runs `cargo build` through the shim
- **THEN** cargo receives `CARGO_BUILD_JOBS=4`

#### Scenario: no config
- **GIVEN** no cargo config that states `build.jobs` and a quota of 11
- **WHEN** the card runs `cargo build`
- **THEN** cargo receives `CARGO_BUILD_JOBS=11`

#### Scenario: a project config that is higher than the quota
- **GIVEN** a project `.cargo/config` with `build.jobs = 64` and a quota of 11
- **WHEN** the card runs `cargo build` in that project
- **THEN** cargo receives `CARGO_BUILD_JOBS=11`
