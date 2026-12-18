# Channel probes

## Why
Unit tests with fake channels prove the logic of the channels service, not that a message really goes in and a reply really comes out. The "Jarvis does not answer" outage had a different cause every time, and nothing could see it.

## What changes
- A light probe every 15 minutes (no model) and a full probe every hour (a real turn), on WhatsApp and Discord, in a test chat with no real person.
- A failed streak raises one alarm with the cause read from the failure (attention panel entry plus notification), and a recovery notice.
- Probe history, readable with the `probes` command.
- Everything comes from `probe.json`; off by default.

## Out of scope
- The light probe does not cover the inbound gateway listening.
