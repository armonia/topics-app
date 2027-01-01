#!/usr/bin/env bash
# Stops what a cut round left running; deletes nothing (Harbor takes away its own
# containers, the relay goes by itself once stopped).
docker ps --format '{{.Names}}' 2>/dev/null | grep -E '^tbench-relay$|__env-main-1$' | xargs -r docker stop -t 5 > /dev/null
# Docker stays off on this node when no round uses it.
if [ "${1:-}" = off ]; then systemctl stop --no-block docker.socket docker.service; fi
exit 0
