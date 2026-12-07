# Desk jobs

Scheduled helpers, all stdlib-only and configured by environment, never by a person's paths.

- `reminders_act.py`: runs the Reminders widget queue (`--refresh` rewrites the data only). Needs `remindctl` on PATH or `REMINDCTL`.
- `desk_agenda.py`: reads the calendars listed in `agenda-sources.json` and writes `agenda.json`. Set `AGENDA_CALENDAR_CLI`.
- `../call-history/export.sh <out.json>`: exports the macOS call history.
- `../estimates/stime.py`: work-time estimate registry and correction (`--selftest`).

Data lives in `REMINDERS_DESK_DIR` (default `~/.topics/reminders-desk`). Schedule them with Topics scheduled jobs (agenda every 15 min, `--refresh` every 5 min, export every 30 min).
