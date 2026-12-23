# dispatched-person-kind

The channels service sends `dispatched: true` on every turn, so the server could not tell a person's message from a cron, steer or recall turn. The body now carries `sender.kind: "person"` for a real person; the server treats a dispatched turn as a person's only when a trusted sender declares it.
