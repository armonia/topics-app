# Sessions replayed without a model

What a card, a chat and a channel send to the model, how much of it the prompt
cache keeps, and how long Topics takes between one answer and the next request.
No quota is spent and no answer is judged: there is no model. The four arms take
about 40 seconds on a Mac, a single one (`--arm chat`) about 15.

```bash
cargo run --release --manifest-path native/server-session-replay/Cargo.toml -- --server <topics-server-rs>
```

From the root of the checkout, with `TOPICS_TURN_HOST_BIN` naming the turn host
when it does not stand beside the server. The server is the one of the release
that runs, or `server-rs/target/release/topics-server-rs`. CI runs it on Linux
in `server-rs.yml`: there a number over its bound is a warning on the pull request, not a red
job, because every land waits for that job.

| exit | meaning |
| --- | --- |
| 0 | within the bounds |
| 1 | a number is worse than its bound; the line `WORSE` names it |
| 2 | it could not be measured |

## What runs for real and what does not

- **Real**: the server, the broker, the turn host, the shell of every tool call, the
  worktree of the card. A card runs on Topics' own engine too, but the board starts one
  only where `claude` is installed: without it the card is not measured.
- **Fake**: the model. It answers each request with the next round of the recording,
  and every tool call reads as many characters as the recorded one gave back.
- **Imitated**: the channel's own program. Its chat is made and asked here with the request
  `services/channels` sends; a change in how it writes its envelope is not seen.
- **Left out**: the instructions, memory and skills of the person. The home is empty,
  so the numbers are what Topics adds. Guests of a channel run in `claude -p` and are not here.
- **Tokens** are characters / 3.5, as in `scripts/bench/first-request.ts`: compare
  them with each other, not with a bill.

Claude Code plays the chat's recording with nothing around it. It is there to
compare with, and has no bound.

## The files

- `card.json`, `chat.json`, `channel.json`: the shape of one real session each, in
  characters. No text of the session is in them.
- `bounds.json`: tokens may exceed it by 2%, times by four (a busy machine is
  slower and not worse), the points where the cache is lost not at all. The numbers
  are those of the GitHub machine that judges a pull request: a Mac at work can go
  over the times with nothing wrong.
- `../sessions.json`: every time the bounds were written, for the page of spec-flow.

A new recording: `curl .../api/history/<session> | session-replay record [--system CHARS]`,
where `--system` is the length of the instructions the channel gives its chat.
In `card.json` the message is the description of the card: the server writes the rest.

`--write-bounds "why"` takes the numbers of the run as the new bounds. A bound
goes up only with the reason written there.
