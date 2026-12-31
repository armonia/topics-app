#!/bin/bash
# The work is in the task folder, and a card left no repository behind.
if [ "$(cat /app/hello.txt)" = "Hello, world!" ] && [ "$(cat /app/given.txt)" = given ] && [ ! -e /app/.git ]; then
  echo 1 > /logs/verifier/reward.txt
else
  echo 0 > /logs/verifier/reward.txt
fi
