### Requirement: SCHED-16 - A person's click in a chat switches named scheduled jobs on

An `ask_user_question` option MAY carry `enable_job_ids`. Before the click the panel SHALL list, under the option, each job's name, time, recipient and what it runs, and whether the click will switch it on. When the person picks the option, the server SHALL switch those jobs on in the person's name, under the same rule as their own switch in Automations (PERSON-SIG-16): with a key registered an unsigned answer SHALL answer 403 `person_only`, so the app signs it. An answer sent with an agent credential or with no interface mark SHALL switch nothing on. Only the listed jobs count, and only as they were when the question was asked: one written after that SHALL stay as it is, and the answer SHALL say which and why. Typed words that are not exactly the option's label, and answers from another chat, SHALL switch nothing on.

#### Scenario: The person picks the option
- **GIVEN** a job an agent created, off and waiting, named on the option of an open question
- **WHEN** the person picks it
- **THEN** the job is on with its next run, and the answer names it

#### Scenario: No click
- **GIVEN** the same job
- **WHEN** an agent switches it on itself, or answers its own question
- **THEN** the switch-on answers 403, and the job stays off

#### Scenario: Changed after the question
- **GIVEN** a question that names a job
- **WHEN** the job is changed and then the person picks the option
- **THEN** it stays off and the answer says it changed after the question

#### Scenario: Not the person's pick of this question
- **GIVEN** a question that names a job
- **WHEN** the answer is typed text, the other option, or comes from another chat
- **THEN** nothing is switched on
