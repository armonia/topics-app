# Chat on a phone: one line for the files, one notice during a restart

## Why
Analysis of a phone screenshot (24/12, 04:51): the changed-files box was two
rows tall for two commands that open the same panel; a command said "queued"
while the activity line said it was running; during a server restart the
browser's own error text showed in red beside the connection notice.

## What Changes
- The changed-files strip is one row at rest (CHAT-CHANGES-02).
- A call with no command yet says it is being written, and the activity line
  names only what is running (CHAT-NTOOL-10).
- A transport failure is silent while the server is away and speaks Italian,
  with Retry, when it is not (CHAT-NETERR-01).

## Impact
Client only: `ChangedFilesStrip`, `ToolCallRow`, `runningToolLabel`,
`ChatInput`, the chat hooks.
