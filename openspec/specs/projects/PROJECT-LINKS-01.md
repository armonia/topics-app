### Requirement: PROJECT-LINKS-01 — A job or a channel that names its project is proposed for it, never linked by itself

`GET /api/project-links` SHALL list the recurring scheduled jobs and the group channels that sit under no project, each with the project its own name or folder says, or with none. A name matches on whole words against the project's name or folder; the names of the agents and the people of the installation never count as a project; two projects named with the same weight are a doubt and give no proposal. The folder counts only when the name says nothing. Reading SHALL NOT link anything. One-time jobs, card jobs and private chats are not listed, and a project the asker cannot see is neither offered nor accepted.

#### Scenario: the name says the project
- **GIVEN** a project "Harbor" and a recurring job "Backup alarm Harbor" with no project
- **WHEN** the list is read
- **THEN** the job comes with the proposal "Harbor", and the job still has no project

#### Scenario: a doubt gives no proposal
- **GIVEN** a job whose name mentions two projects further in than its first word
- **WHEN** the list is read
- **THEN** the job is listed with no proposal

#### Scenario: no channel service
- **GIVEN** an installation with no channel service
- **WHEN** the list is read
- **THEN** only the jobs are listed
