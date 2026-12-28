# chat-file-hover

## Why

The card of a file (first lines, «Apri», «Vai alla cartella») was only on the tool rows. A file named in the text of a message had nothing, pictures had no thumbnail, and the card flashed open while the pointer crossed a line.

## What changes

- The same two cards, `FilePathPreview` and `ShellCommandHover`, open after a short wait, on keyboard focus and on a held finger.
- A path written in a message (bare, code span or link) gets the file card.
- A picture shows as a thumbnail; a deleted file says so; a file in a protected folder is not read.
- `GET /api/files/content?preview=1`, in both servers.
