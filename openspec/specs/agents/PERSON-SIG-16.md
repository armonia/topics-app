### Requirement: PERSON-SIG-16 - The person chooses once whether the jobs agents create start on their own

`scheduledDelivery.agentJobs` SHALL be `ask` by default. With `auto` a scheduled job created without the person's signature SHALL be born as asked (on by default), a `deliver` block included, and a `PATCH enabled:true` without the signature SHALL pass, both only for what the fixed refusals and the permission policy let through (PERMPOL-08); scheduled cards stay reserved. A `PUT /api/app-settings` that moves the value in force from `ask` to `auto` SHALL answer 403 without the person's signature and leave the setting as it was; from `auto` to `ask`, and every other change of that JSON, SHALL pass without it. A `PUT /api/app-settings` text value holding a lone surrogate or starting with a byte order mark (U+FEFF, U+FFFE) SHALL answer 400 and change nothing, since the store would read back another text than the one judged. `scheduledDelivery` SHALL be a JSON object, else 400, and SHALL be stored re-serialised from what was parsed. While the value is `ask` (and for a scheduled card in both modes), a `PATCH` without the signature that changes the action, the schedule, the project or the delivery of a job not already waiting SHALL take its approval away: the job is switched off, waits for the owner and they are told. The same request carrying the interface mark SHALL answer 403 `person_only` and change nothing, so the app signs it and the approval stays. Postponing a one-time job, and taking a job that is on out of shadow mode, SHALL count as a change of its schedule and as switching it on; with `auto`, a change of the schedule is judged (PERMPOL-08). So a job or a card that was on before this rule keeps running as it was, but an unsigned change of its hour now switches it off. A `POST .../run` without the signature on a job that is switched off SHALL answer 403.

A signed request that switches a job on, runs one that is off or converts it into a card SHALL name the version the person saw (`seen`, the job's `contentDigest`: name, action, schedule, project and delivery); without it, or when the job is another by then, the answer SHALL be 409 `job_changed` and nothing changes. Any other change that sends `seen` is held to it too. The tools settings page SHALL show the choice as a switch that writes only that key and keeps the rest of the JSON.

#### Scenario: Agents start their own jobs
- **GIVEN** a registered key and `agentJobs` at `auto`
- **WHEN** an unsigned POST creates a job with a delivery, or an unsigned PATCH turns a job on
- **THEN** the job, which the permission policy let through, is on with its next run and nothing waits for the owner, while the same PATCH on a scheduled card answers 403

#### Scenario: An agent opens the setting for itself
- **GIVEN** a registered key and `agentJobs` at `ask`
- **WHEN** an unsigned PUT writes `auto`
- **THEN** it answers 403 and the setting stays, while the signed request passes and going back to `ask` needs no signature

#### Scenario: A value the store would read back differently
- **GIVEN** `agentJobs` at `ask`
- **WHEN** an unsigned PUT sends a lone surrogate next to a stray quote so that only the stored text parses as `auto`
- **THEN** it answers 400 and the setting stays

#### Scenario: A byte-swapped value
- **GIVEN** `agentJobs` at `ask`
- **WHEN** an unsigned PUT sends U+FFFE followed by the byte-swapped text of `{"agentJobs":"auto"}`
- **THEN** it answers 400 and the setting stays

#### Scenario: An agent rewrites an approved job
- **GIVEN** a registered key, `agentJobs` at `ask` and a job the owner approved
- **WHEN** an unsigned PATCH changes its command, prompt, schedule or delivery
- **THEN** the job is off and waits for the owner, while a rename or the same content sent again leaves it on

#### Scenario: An agent runs a job that is off
- **GIVEN** a registered key, `agentJobs` at `ask` and a one-time job created off
- **WHEN** an unsigned POST asks to run it
- **THEN** it answers 403 and no run exists

#### Scenario: The switch keeps the delivery settings
- **GIVEN** a `scheduledDelivery` with an owner and quiet hours
- **WHEN** the person turns the switch on and off
- **THEN** only `agentJobs` changes

#### Scenario: The job changes while the person confirms
- **GIVEN** a registered key and a job that waits for the owner
- **WHEN** an agent rewrites it after the app read it and before the signed `enabled:true` arrives
- **THEN** the signed request answers 409 `job_changed` and the job stays off; read again and signed, it goes on

#### Scenario: An agent moves an approved one-time job
- **GIVEN** a registered key, `agentJobs` at `ask` and a one-time job the owner approved
- **WHEN** an unsigned request changes its schedule or postpones it
- **THEN** the job is off and waits for the owner, while moving the next round of a recurring job stays open
