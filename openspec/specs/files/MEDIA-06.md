### Requirement: MEDIA-06 — A clip in a message SHALL be a player, and a file that is gone SHALL say so

A video file named by a message (the `MEDIA:` marker, an `[Attached file: …]`,
the `media` array, a markdown link to a file on this disk, a markdown image)
SHALL be drawn as a player: stopped, with its controls, on its first frame,
with sound once the person presses play (CHAT-MEDIA-VIDEO-01), played in place
on a phone, as wide as the column and at most 60vh tall, with the file to save
under it.
A link SHALL keep its words in the sentence, with the player under them. A link
to a clip of the web stays a link.

The player SHALL have its final box before its bytes: the server sends the size
of a clip in `mediaSizes` (CHAT-MEDIA-BOX-01), read from its header, turned when
the clip was filmed upright. Without a size the box is 16:9. The player
comes with the code of the messages, not with the first load.

A `.webm` SHALL be a player or a sound by its CONTENT, not by its extension: the
server sends `[0, 0]` for a file with no picture. A voice message stays a voice
message.

A picture, a clip, a sound or any other file that is not there any more SHALL be
the same row: its name and «The file is gone», with the date when the standing
cleanup took it (410 and `X-Media-Removed`). That row SHALL offer nothing to
press. A clip the device cannot decode SHALL say so and offer to open the file
or to download it, also when the engine reports no error (VP9 where it is
missing: the player waits for a frame forever); nothing is converted.

A clip on a card of the board SHALL show its first frame also on a phone that
refuses to play by itself.

#### Scenario: a screen recording attached to an answer, on a phone
- **GIVEN** a `.webm` or an `.mp4` in an allowed folder
- **WHEN** a chat that names it is opened
- **THEN** a stopped player as wide as the column shows its first frame, with sound once played
- **AND** what is under it does not move when its bytes arrive

#### Scenario: a clip named by a link or by the image syntax
- **WHEN** an answer writes `[the clip](/path/clip.mp4)` or `![the clip](/path/clip.mp4)`
- **THEN** the same player is drawn

#### Scenario: a webm with sound and no picture
- **WHEN** a message names it
- **THEN** a sound player is drawn

#### Scenario: a file that is gone
- **GIVEN** a message that names a picture, a clip and a document no longer on disk
- **WHEN** the chat is opened
- **THEN** the three rows read «The file is gone» with their names, and none has a link

#### Scenario: a clip in a format the device does not play
- **WHEN** the player reports it cannot decode the file, or the file holds a codec the engine says it does not have
- **THEN** the row says so, with «Open» and «Download»
