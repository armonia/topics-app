### Requirement: TURN-CEILING-05 — A hot machine is cooled by Topics itself, whoever is loading it

Topics SHALL keep one reading of the computer (CPU, GPU, thermal state, load per core, sustained swap), judged on the mean of the last readings, so one reading out of line SHALL neither start nor restart a count. Load that lasts sixty seconds SHALL start the remedies, one step at a time: compiles and static checks on the efficiency cores (never a test run), then new cards and delivery proofs waiting or going elsewhere, then self-started turns waiting, then resumable work paused, hobby projects first. They SHALL be undone, a step and a few jobs at a time, only after two minutes under the lower threshold. A job SHALL be paused at most once per episode. Nothing SHALL be killed, and a message a person writes SHALL start at once. Things SHALL wait or be paused for load only once Topics' own work holds a fifth of the machine, and SHALL stop doing so only after two minutes under a tenth. A card held for half an hour SHALL start anyway, one at a time. Only processes born of a chat or a card SHALL be slowed or paused, never what a person starts in their own terminal (also what they left running in a shell they then closed), and every paused tree SHALL pass the same screen (no server, no agent CLI, no tree with an outside connection). A slowed process SHALL be written down first, so a restart gives it back its speed; the speed SHALL go back to the same process only and to everything it started meanwhile. A switch in the settings SHALL turn all of it off.

While the computer is slowed, the column (and so the phone) and the top-bar menu SHALL show one line, «{machine} busy · {what} · {when}», and calm SHALL show nothing. {what} SHALL be the kind of work, else the name of the command, else (a load that is not Topics' own) the application that weighs most with all its processes counted together; {when} SHALL be the time left, else how many things wait; with neither known the line SHALL say everything is slower, never that the computer is busy alone. In the app the line is a system notice (LAYOUT-49): a press SHALL say what weighs and since when, how many things wait and when they go on by themselves, and let the person resume everything that is held at once. What waits, in a chat or on a card, SHALL say what it waits for and offer «resume now» to a person, not to an agent. A time SHALL come only from past runs of the same job and disappear once passed. A parent SHALL be told that a child held for load is held, and not to restart it.

A channel SHALL tell who is waiting nothing about the delay, since no true time for an answer exists. The owner SHALL be asked once, only when the remedies have not been enough for ten minutes, in their private chat; the choice to pause the work that weighs most or leave it SHALL be made in the app, and a channel SHALL offer no command for it. Where others can read, the line SHALL only say that a choice waits in the app.

#### Scenario: four kinds of work at once
- **WHEN** a chat, a card, a sub-agent and a detached job load the machine for a minute
- **THEN** the remedies SHALL be applied in order, and everything SHALL resume by itself when it cools

#### Scenario: a delay on a channel
- **WHEN** a person waits for an answer while the computer is busy
- **THEN** no message about the delay SHALL be sent

#### Scenario: a load that is not ours, with no end in sight
- **WHEN** another application's processes weigh most and two things wait
- **THEN** the line SHALL name the application and say that two wait

#### Scenario: a person resumes everything
- **WHEN** a person asks to resume all that is held
- **THEN** every queued turn SHALL start and every paused job SHALL continue, and neither SHALL be paused again this episode
