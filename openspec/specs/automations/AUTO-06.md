### Requirement: AUTO-06 — Stato e interruttore sono di chi esegue
A job that both Jarvis and Topics know SHALL show the state of the one that runs it, and its switch and commands SHALL reach that one. Topics runs it when its copy is on and not in shadow mode; otherwise Jarvis does. Whether Jarvis runs a job SHALL be read from its own word on it (`engineEnabled`), never from the state of the Topics copy: when that word is missing, the state SHALL be shown as unknown and the commands held, and the row SHALL say why. The panel SHALL NOT offer a command that switches a second engine on for the same job. A job on in both SHALL be shown as broken, and switching it off SHALL switch both off. The old routes (`/api/cron/jobs`) SHALL list the jobs Topics knows too, with their state; they SHALL refuse to switch on, run or delete one only while its Topics copy is on (not in shadow mode), and SHALL always switch it off. Until Jarvis has listed its jobs, the switch and the run of an off copy brought over from Jarvis SHALL be held, and the row SHALL say why.

#### Scenario: On in Jarvis, off in Topics
- **WHEN** a job brought over from Jarvis is off in Topics and on in Jarvis
- **THEN** it reads as on, and its switch turns the Jarvis job off, leaving the Topics copy off

#### Scenario: On in Topics, paused in Jarvis
- **WHEN** a job is on in Topics and paused in Jarvis
- **THEN** it reads as on and is never said to start twice

#### Scenario: The switch command on a job both know
- **WHEN** `cron disable` names a job Jarvis runs itself and Topics holds a copy of
- **THEN** both are off
- **AND WHEN** `cron enable` names a job Jarvis already runs
- **THEN** the Topics copy stays off and the command says so

#### Scenario: A Jarvis that does not say
- **WHEN** the list comes from a `jarvis-channels` without `engineEnabled`
- **THEN** the switch of a job both know is held and its row says why

#### Scenario: Jarvis has not answered yet
- **WHEN** the panel is open and the list of Jarvis jobs is still loading or failed
- **THEN** an off copy brought over from Jarvis cannot be switched on or run, and its row says why
