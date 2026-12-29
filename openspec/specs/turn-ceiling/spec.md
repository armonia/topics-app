# turn-ceiling Specification

## Purpose

One machine-wide limit on what works together on the computer: chats and cards counted as one, and nothing left behind by a chat running unseen for ever.

## Requirements

### Requirement: TURN-CEILING-01 - Turns that start by themselves wait for room on the machine

Topics SHALL keep one count of the turns open on the machine, chats included. A turn waiting for a person (a question or a permission on screen) SHALL NOT count. A turn that starts by itself (boot resume, wake, mail, cron, sub-agent, agent message) SHALL wait in line while the count is at its ceiling (the number of cores) or the load is over 150% per core, and its chat SHALL say so in one line. A message a person writes SHALL start at once. Admissions SHALL go out in groups, so a restart does not bring every chat back together. With nothing open the head of the line SHALL start whatever the load, and a turn that waited twenty minutes SHALL start with the next group, the wait counted across restarts. A card's self-started resume SHALL wait at the dispatcher's door and, held long enough, move to another machine.

Nothing in line SHALL be lost. A wake SHALL NOT count as delivered before its turn starts, and a chat busy when its place comes SHALL get it after that turn. A sub-agent's task SHALL be kept until its turn opens, and a restart SHALL send it again. An agent's message held for the machine SHALL be on disk until it is sent. A parent whose child waited in line SHALL NOT wait a second time for that child's result, and what already waited and finds its chat busy SHALL NOT go to the back of the line.

A goal or turn-end hook nudge held for the machine SHALL be on disk too, and a goal nudge SHALL be dropped if its goal no longer runs. A turn a channel posts for a person (`sender.kind: "person"`) SHALL start at once, one it marks `turnKind: "auto"` SHALL wait in line, and one with neither (an older channels service) SHALL start at once. With the ceiling turned off, messages already on disk SHALL be sent.

#### Scenario: twenty cut turns over the ceiling
- **WHEN** the machine is over its ceiling and twenty chats are due a resume
- **THEN** none SHALL start together, and each SHALL be told it is in line

#### Scenario: a person writes
- **WHEN** a person sends a message while the machine is over its ceiling
- **THEN** that turn SHALL start at once

#### Scenario: chats waiting for a person
- **WHEN** twelve turns are open on a twelve-core machine and four of them wait for a person
- **THEN** a resume SHALL start without waiting in line

#### Scenario: a restart with a turn long in line
- **WHEN** the server restarts while a turn has waited fifteen minutes
- **THEN** it SHALL start within five more

#### Scenario: room comes back
- **WHEN** the machine drops under its ceiling
- **THEN** the waiting chats SHALL start a group at a time, and a chat written in meanwhile SHALL NOT be resent

#### Scenario: the server restarts with work in line
- **WHEN** a wake, a sub-agent's task or an agent's message is waiting and the server restarts
- **THEN** it SHALL still be owed, and SHALL be sent after the restart

#### Scenario: a person writes where something is waiting
- **WHEN** a person's turn is running in the chat when the place comes
- **THEN** what waited SHALL start after that turn

#### Scenario: the chat a message waits for is busy for hours
- **WHEN** a held message's place comes and its chat answers somebody else for longer than any retry
- **THEN** the message SHALL stay on disk until the chat takes it, SHALL be sent once, and its wait SHALL hold no thread of the server

#### Scenario: nobody can take a held message
- **WHEN** a held message is sent while the server closes, the chat's engine is not there or the route fails
- **THEN** it SHALL stay on disk, SHALL be tried again for a minute, and SHALL be sent after the next restart at the latest

#### Scenario: a person writes in a chat that is in line
- **WHEN** a person's turn starts in a chat that is waiting, wherever it stands in the line
- **THEN** the chat SHALL stop saying it waits, and the others SHALL keep their order

#### Scenario: a goal nudge in line at a restart
- **WHEN** the server restarts while a goal's nudge waits its place
- **THEN** it SHALL be sent after the restart, unless the goal was closed

#### Scenario: a channel's own round
- **WHEN** a channel posts a cron or job round while the machine is over its ceiling
- **THEN** it SHALL wait in line, while a person's message on the same channel SHALL start at once

### Requirement: TURN-CEILING-02 - What a chat leaves running stays on its account

A process a chat started and left detached (`nohup`, `&`, `setsid`) SHALL stay attributed to that chat after it is reparented, and after the chat's own process is gone. The CPU of processes that started and ended between two readings SHALL count as the fleet's.

#### Scenario: a detached server
- **WHEN** the shell that started a server ends
- **THEN** the server SHALL still be billed to the chat

### Requirement: TURN-CEILING-03 - A preview a stopped chat left behind is closed

A detached process of a chat that listens on a port SHALL be closed after twelve hours in which nobody connected to it, it used no CPU and the chat stayed still, and the chat SHALL get one line with the command that starts it again. A declared service, a process using the CPU, or one whose connections cannot be read SHALL NOT be closed.

#### Scenario: an abandoned preview
- **WHEN** nobody has connected for twelve hours to a server a stopped chat left up
- **THEN** it SHALL be closed and the chat SHALL be told how to reopen it

### Requirement: TURN-CEILING-04 - A worktree preview nobody opens sleeps until somebody does

A preview Topics runs that nobody has been connected to for thirty minutes SHALL be closed, its port held, and the preview SHALL start again on that port at the next request. A contract script that only runs one file SHALL be spawned without a `bun run` launcher beside it.

#### Scenario: opening a sleeping preview
- **WHEN** somebody opens the link of a sleeping preview
- **THEN** the preview SHALL start again on the same port

### Requirement: TURN-CEILING-06 - The line reads each chat once per look

Counting the places SHALL NOT read the database once per waiter: whether an open chat waits for a person SHALL be read at most once per second for each chat, however many turns ask.

#### Scenario: twenty turns ask at the same look
- **WHEN** two chats are working and twenty turns ask for a place within the same second
- **THEN** the server SHALL read the last message of each of the two chats once
