#!/usr/bin/env bash
# Prints {"fiveHour":<pct>,"weekly":<pct>} of the account that serves a request
# right now, read from the rate limit headers of a tiny call to the endpoint.
# A status page that lists every account cannot tell which one is being spent.
# For QUOTA_COMMAND on Claude arms. Env: ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN.
set -euo pipefail
curl -s -m 60 -D - -o /dev/null "${ANTHROPIC_BASE_URL:?}/v1/messages" \
  -H "authorization: Bearer ${ANTHROPIC_AUTH_TOKEN:?}" -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{"model":"claude-sonnet-5-5","max_tokens":1,"messages":[{"role":"user","content":"hi"}]}' |
  awk -F': *' '
    tolower($1) == "anthropic-ratelimit-unified-5h-utilization" { five = $2 * 100 }
    tolower($1) == "anthropic-ratelimit-unified-7d-utilization" { week = $2 * 100; seen = 1 }
    END { if (!seen) exit 1; printf "{\"fiveHour\": %.1f, \"weekly\": %.1f}\n", five, week }'
