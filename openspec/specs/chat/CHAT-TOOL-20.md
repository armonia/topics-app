### Requirement: CHAT-TOOL-20 - An MCP tool or a page being read says how it goes, or that it has not answered

While a call that is neither a command nor a file is running, its open card SHALL
say from the first frame what is known of its progress, or that no answer has come
(`call-running-status`). For how long is on the row (`tool-elapsed`), in whole
seconds, and SHALL NOT be said twice. Nothing is worked out that the source did not
say.

- **An MCP tool, native runtime.** The call SHALL carry a `progressToken`, and each
  `notifications/progress` SHALL replace the partial text of the card
  (`tool-call-partial`): the server's `message`, and `done/total`, or a percentage
  when the total is not a count. With neither, the number it sent.
- **A page being read, native runtime.** `web_fetch` SHALL say how many bytes have
  arrived. It SHALL NOT say out of how many: a compressed page declares another size.
- An open page has its address as the link in the card, and not beside the title too.
- A tool that says nothing: «Non ha ancora risposto». This is
  the case of every Topics tool, and of every MCP tool or page on Claude Code,
  whose CLI keeps the progress to itself.
- At most one update every 250 ms, none after the answer.
- The turn host SHALL ask for progress with `X-Topics-Progress: 1` on
  `/api/mcp/call`. The answer then has one `{"progress": text}` line for each, before
  the value. A caller that does not ask SHALL get the answer alone, as before.

#### Scenario: a server that reports

- **GIVEN** an MCP tool that sends «Reading» with progress 1 of 3
- **THEN** the card reads «Reading (1/3)» before the tool answers
- **AND** the answer takes its place

#### Scenario: a page that arrives slowly

- **GIVEN** a `web_fetch` whose page arrives in pieces
- **THEN** the card reads «Ricevuti 40 KB», and the number grows
