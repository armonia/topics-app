### Requirement: PERSON-SIG-16 - The person chooses once whether the jobs agents create start on their own

In this requirement, and for scheduled jobs only, "the person's signature" means the person: their signature or passkey when a key is registered, a request with the interface mark and no agent credential when none is (unless `TOPICS_REQUIRE_PERSON_SIGNATURE=1`). So with no key the app creates, switches on, changes, postpones, runs and deletes without asking anything; the limit of that choice is that a program copying the interface mark passes too. With a key registered, the app's unsigned creation of a job asked on, unsigned start and unsigned change of what an approved job runs SHALL answer 403 `person_only` and change nothing, so the app signs them. A request with an agent credential, or with no mark, is never the person.

`scheduledDelivery.agentJobs` SHALL be `ask` by default. With `auto` a scheduled job created without the person's signature SHALL be born as asked (on by default), a `deliver` of `{to:"owner"}` included, and a `PATCH enabled:true` without the signature SHALL pass, both only for what the fixed refusals and the permission policy let through (PERMPOL-08); scheduled cards stay reserved. A `PUT /api/app-settings` that moves the value in force from `ask` to `auto` SHALL answer 403 without the person's signature and leave the setting as it was; from `auto` to `ask`, and every other change of that JSON, SHALL pass without it, except a new or different `owner` or `adapter` in force, which SHALL answer 403 the same way, in both modes: the receiver and the sending command are part of what the person approved. Removing one, or clearing the whole setting, SHALL be the person's too, in the sense above: with no key their click passes, an agent's credential answers 403. A `PUT /api/app-settings` text value holding a lone surrogate or starting with a byte order mark (U+FEFF, U+FFFE) SHALL answer 400 and change nothing, since the store would read back another text than the one judged. `scheduledDelivery` SHALL be a JSON object, else 400, and SHALL be stored re-serialised from what was parsed. While the value is `ask` (and for a scheduled card in both modes), a `PATCH` without the signature that changes the action, the schedule, the project or the delivery of a job not already waiting SHALL take its approval away: the job is switched off, waits for the owner and they are told. The same request carrying the interface mark SHALL answer 403 `person_only` and change nothing, so the app signs it and the approval stays; a scheduled card changed on its board follows the rule below instead. Postponing a one-time job, and taking a job that is on out of shadow mode, SHALL count as a change of its schedule and as switching it on; with `auto`, a change of the schedule is judged (PERMPOL-08). So a job that was on before this rule keeps running as it was, but an unsigned change of its hour now switches it off. A `POST .../run` without the signature on a job that is switched off SHALL answer 403.

Two gestures on the person's own automations are NOT reserved to the signature: a click from the interface (its mark and no agent credential) SHALL be enough, key registered or not, on macOS too, and the app SHALL never ask for Touch ID or a passkey for them:
- switching on (`PATCH /api/cron/jobs/:id` with `enabled:true`) or running (`POST /api/cron/jobs/:id/run`) a job of `jarvis-channels`, in both modes and whether it is on or off. Any other request SHALL answer 403 `person_only` and the scheduler SHALL NOT be called: what such a job runs is not known to Topics, so an agent's start cannot be judged. Switching one off stays open.
- changing the text or the hour of a scheduled card on its board (`PATCH /api/boards/:projectId/scheduled-cards/:id`). From the interface the change SHALL be saved and the approval SHALL stay. Any other request that changes what an approved card creates or when, whether the card is on or off, SHALL be saved and SHALL take its approval away: the card is off, waits for the owner and one row on the bell names it. The same content sent again changes nothing, a card already waiting keeps waiting, and switching a card on stays reserved (PERSON-SIG-01).

Without the signature the only delivery that passes is `{to:"owner"}`, in both modes. A job asked on with any other delivery SHALL be born off and wait for the owner. An unsigned `PATCH` that switches such a job on, or `POST .../run` while it is off, SHALL answer 403; one that moves the delivery of a job there, or changes the content of a job that delivers there, SHALL take its approval away.

At most 20 jobs started without the person's signature SHALL be on at once in the installation. The next one SHALL be off and wait for the owner, and one notice a day SHALL tell them the limit is reached.

A job the person switched off SHALL be switched on again, run or deleted only by the person: an unsigned request answers 403, also after an agent rewrote the job, since deleted and made again it would be on. Who switched a job off SHALL be stored. Every job already off when this is first stored SHALL count as switched off by the person.

The author of a job SHALL be read from the request (its credential and its interface mark), never from the `createdBy` the caller declares, and the Automations row SHALL show it.

A signed request that switches a job on, runs one that is off or converts it into a card SHALL name the version the person saw (`seen`, the job's `contentDigest`: name, action, schedule, project and delivery); without it, or when the job is another by then, the answer SHALL be 409 `job_changed` and nothing changes. Any other change that sends `seen` is held to it too. The tools settings page SHALL show the choice as a switch that writes only that key and keeps the rest of the JSON.

#### Scenario: Agents start their own jobs
- **GIVEN** a registered key and `agentJobs` at `auto`
- **WHEN** an unsigned POST creates a job with a delivery, or an unsigned PATCH turns a job on
- **THEN** the job, which the permission policy let through, is on with its next run and nothing waits for the owner, while the same PATCH on a scheduled card answers 403

#### Scenario: A job of the other scheduler
- **WHEN** the interface switches on or runs a `jarvis-channels` job with no signature, with a key registered or with none, on macOS too
- **THEN** it passes, while a request with an agent credential or with no mark answers 403 and the scheduler is not called, and `enabled:false` passes for anyone

#### Scenario: An approved scheduled card, edited on its board
- **GIVEN** a scheduled card the person approved, on or off
- **WHEN** its text or its hour is changed on the board
- **THEN** from the interface the change is saved and the approval stays, with no signature asked; from an agent the change is saved, the card is off, waits for the person and they are told on the bell

#### Scenario: A delivery to someone else
- **GIVEN** a registered key and `agentJobs` at `auto`
- **WHEN** an unsigned POST asks for a job that delivers to a channel and a chat, or an unsigned PATCH moves there the delivery of a job the owner signed
- **THEN** the job is off and waits for the owner, and nothing is sent until they switch it on

#### Scenario: An agent changes where the outcomes go
- **GIVEN** an owner and an adapter in `scheduledDelivery`
- **WHEN** an unsigned PUT writes another owner or another adapter
- **THEN** it answers 403 and the setting stays

#### Scenario: The limit
- **GIVEN** `agentJobs` at `auto` and 20 jobs of agents on
- **WHEN** an agent creates or switches on one more
- **THEN** it is off, waits for the owner, and they are told the limit is reached

#### Scenario: The person switched it off
- **GIVEN** `agentJobs` at `auto` and a job the person switched off
- **WHEN** an unsigned PATCH asks `enabled:true`, or an unsigned POST runs it
- **THEN** it answers 403 and the job stays off

#### Scenario: No key
- **GIVEN** no registered key
- **WHEN** the interface creates a job, changes its command or hour, postpones it or runs it while it is off
- **THEN** it happens and the job stays approved, while the same request with an agent credential answers 403 or takes the approval away

#### Scenario: Deleting what the person switched off
- **GIVEN** a job the person switched off
- **WHEN** an agent asks to delete it
- **THEN** it answers 403 and the job stays

#### Scenario: A declared author
- **GIVEN** a request carrying an agent credential
- **WHEN** it creates a job declaring `createdBy:"user"`
- **THEN** the row says an agent made it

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

#### Scenario: An agent clears the delivery settings
- **GIVEN** an owner in `scheduledDelivery`
- **WHEN** an unsigned PUT with an agent credential writes `null` or `{}`
- **THEN** it answers 403 and the setting stays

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
