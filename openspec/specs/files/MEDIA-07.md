### Requirement: MEDIA-07 — A page an agent opens SHALL be born muted, and only the person SHALL turn its sound on

A site opened by an agent played music on the person's speakers from a minimized
browser, and nothing on screen said where it came from.

A page opened by an agent SHALL start muted, the WHOLE page: `<audio>`,
`<video>`, Web Audio and frames of other origins. The mute SHALL be the
engine's own page mute, not a script in the page, and SHALL hold after a
navigation, after a reload, and while the browser is minimized or its view is
hidden. A tab or a popup that page opens SHALL be muted too. The pages of the
server SHALL make no sound where they run; the mirror a phone or a tablet draws
of an agent's page SHALL be muted the same way.

Only a gesture of the person SHALL turn the sound on: the speaker on the tab,
or its row in the tab's sheet, which is where it stands on a phone. No tool, no
command and no script of an agent SHALL turn it on; the agent can say in the
chat that there is something to hear. The choice SHALL be of that tab alone,
never of the site, and SHALL end when the page is made again or when the agent
takes the tab to another site.

A muted page that played SHALL show a crossed speaker until its next
navigation. A page that plays SHALL be visible at rest: on its tab, on its tab
in the minimized browser, and as a count on its chat's row in the sidebar. A
click there SHALL mute it. The speaker SHALL NOT move the tab's name.

A page the person opened SHALL sound as before, with the same speaker.

#### Scenario: an agent opens a site that plays
- **GIVEN** a page with `<audio>`, `<video>`, an `AudioContext` and a frame of another origin that play by themselves
- **WHEN** an agent opens it
- **THEN** nothing reaches the output, and its tab shows a crossed speaker
- **AND** the same holds after a reload, after a navigation, and with the view hidden

#### Scenario: the person turns the sound on
- **GIVEN** that page
- **WHEN** the person clicks the speaker on its tab
- **THEN** the page is heard, and its tab and its chat's row say so
- **WHEN** the person clicks the sound on the chat's row
- **THEN** the page is muted

#### Scenario: the agent goes elsewhere
- **GIVEN** an agent's page whose sound the person turned on
- **WHEN** the agent opens another site in that tab
- **THEN** the page is muted again

#### Scenario: a page of the person
- **GIVEN** a page the person opened
- **WHEN** it plays
- **THEN** it is heard as before, and its tab shows the speaker that mutes it

#### Scenario: on a phone
- **WHEN** the person opens the sheet of a tab whose page has a sound
- **THEN** the speaker is a row of the sheet, at least 44 px tall
