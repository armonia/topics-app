### Requirement: CHAT-TOOL-19 - A file grows in its card while the model writes it

While a call that writes a file is being written, on every engine that announces
it early (`write_file`, `edit_file`, Claude Code's `Write` and `Edit`), its card
SHALL show how many lines have arrived («8 righe finora») and the last 8 of them
(`file-writing-tail`), one row each. The name of the file is in the title of the
row, as soon as it is known, and SHALL NOT be repeated under it. The card SHALL
take the room of the 8 lines when it opens, so nothing under it moves while the
text arrives.

- A partial update SHALL carry the END of the text being written, 2,000 characters
  at most and whole lines of it, with `lines_above`: how many lines come before.
  It replaces the one before it, so a window that reconnects shows the text once.
- Of an edit, the side being written is the one shown, and the card says which.
- The first piece SHALL go out as soon as it reads (looked at every 50 ms); the
  following ones SHALL be at least 500 ms apart, more on a longer text
  (CHAT-TOOL-17): 20 KB/s at most. The complete input SHALL go out as soon as the
  call is written, without waiting for that pace.
- `write_file` and `edit_file` SHALL be sent with `eager_input_streaming`.
- The body SHALL open by itself once there is text. With none yet it reads
  «sta scrivendo il file…», never an empty box.
- A call cut halfway SHALL keep this shape: a piece is never drawn as the file.
- `NotebookEdit` shows its notebook and cell, not the text: its card has no place for it.

#### Scenario: a long file is written

- **GIVEN** a native turn whose model takes 10 s to write a file of 60 lines
- **WHEN** 5 s have passed
- **THEN** the title names the file, once, and the card shows the last 8 lines written so far
- **AND** the number of lines arrived goes up, and the height of the card does not

#### Scenario: the connection drops and comes back

- **WHEN** the window reconnects while the file is still being written
- **THEN** the tail goes on from where the model is, with no line twice
