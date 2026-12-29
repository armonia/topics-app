### Requirement: MEDIA-05 — A clip opened in Topics SHALL start stopped and muted

Whoever works next to the app SHALL NOT hear a video or audio file it opens:
the person presses play.

A NAVIGATION to a video or audio file of `/api/media` SHALL receive a page with a
player that is paused and muted, never the bytes (the web engine's own media
document autoplays with sound). A subresource (`<video src>`, a download link)
SHALL keep receiving the bytes. The evidence viewer of the board SHALL open a
clip paused and muted. The sound of a real web
site opened in the pane is MEDIA-07's.

A stopped clip SHALL show its first frame, not a black box, in the engine of the
Mac app too: WebKit loads only the metadata of a stopped clip, so its address
carries a media fragment. A download link SHALL NOT carry it.

#### Scenario: an agent opens a clip in the pane
- **GIVEN** an .mp4 with a sound track in an allowed folder
- **WHEN** it is opened with the pane tool
- **THEN** the player is paused and muted

#### Scenario: a clip in the evidence viewer
- **WHEN** the person opens a clip in the evidence viewer
- **THEN** it is paused and muted

#### Scenario: a stopped clip in the Mac app
- **WHEN** a clip is opened in a WebKit pane
- **THEN** its first frame is visible before the person presses play
