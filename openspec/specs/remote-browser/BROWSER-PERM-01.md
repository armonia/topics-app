### Requirement: BROWSER-PERM-01 — A site asks before it uses the camera or the microphone

A page opened in a browser pane, or in a window that page opens, SHALL get the
camera or the microphone only after a person says yes. The question SHALL be the
engine's own and SHALL name the site; an engine that has no question SHALL refuse.

Topics' own windows SHALL NOT ask it: dictation and voice notes start with the
gesture that asks for them. So those windows (the main one, a detached one, a
group's one) SHALL hold Topics only: no link SHALL turn one into a site, and a
file shown in one SHALL NOT run code of its own.

#### Scenario: a site in a browser pane
- **GIVEN** a site open in a browser pane
- **WHEN** the page requests the camera or the microphone
- **THEN** a question SHALL name the site, and the page SHALL wait for the answer
- **AND** a refusal SHALL reach the page as an error

#### Scenario: a window opened by the site
- **GIVEN** a window opened by a page in a browser pane
- **WHEN** that window requests the camera or the microphone
- **THEN** the same question SHALL appear

#### Scenario: dictation
- **GIVEN** a Topics window
- **WHEN** a person starts dictation
- **THEN** Topics SHALL NOT show a question that names a site

#### Scenario: a link in a group's window
- **GIVEN** a group open in its own window
- **WHEN** something in that window navigates it to a site
- **THEN** the window SHALL stay on Topics

#### Scenario: the preview of a Markdown file from the disk
- **GIVEN** a `.md` with an `<iframe srcdoc>`, a `<script>` and a link to a site
- **WHEN** its preview opens
- **THEN** the first two SHALL NOT reach the page
- **AND** the link SHALL open like every link of the app
