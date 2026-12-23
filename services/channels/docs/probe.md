# Synthetic probes

`probe.json` in the data folder turns them on. Without it nothing is sent.

```json
{
  "user": "<id of the probe sender on the channel>",
  "marker": "[probe]",
  "light_every_secs": 900,
  "full_every_secs": 3600,
  "light_timeout_secs": 60,
  "full_timeout_secs": 300,
  "alarm_after": 1,
  "attention_url": "<the attention-panel endpoint, empty = none>",
  "notify_argv": ["<notification command>", "<fixed args>"],
  "targets": [
    { "channel": "whatsapp", "account": "default", "chat": "<test chat>" },
    { "channel": "discord", "account": "default", "chat": "<test channel>", "thread": "<test thread>" }
  ]
}
```

- Light probe: the service injects a marked message from `user` into the test chat, answers it itself (no model) and
  measures how long the reply takes to be sent. It proves routing, queue and the send leg of the transport.
- Full probe: a plain message from `user`; it needs a real turn, so it also proves Topics, the quota and the model.
  `user` must be allowed to wake Jarvis in that chat (a group rule), and the chat must hold no real person.
- A failure reads back to a cause (network, WhatsApp session, Discord gateway, Topics, quota, no answer), is raised once
  per streak (`alarm_after`) and cleared with one notice. History: `jarvis-channels probes [n]`.
