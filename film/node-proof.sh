#!/bin/bash
# The browser proofs on the node.
export PATH="$HOME/.bun/bin:$PATH"
bun install --frozen-lockfile --ignore-scripts > /dev/null 2>&1; npm rebuild node-pty > /dev/null 2>&1; bun run scripts/fix-node-pty-exec-bit.ts > /dev/null 2>&1
(cd client && bun install --frozen-lockfile > /dev/null 2>&1)
npx playwright install chromium webkit 2>&1 | tail -2
export CHROMIUM_PATH="$(find "$HOME/.cache/ms-playwright" -maxdepth 3 -type f -name chrome -path '*chrome-linux*' | sort -V | tail -1)"
bun run build:client > /tmp/nf-build.log 2>&1 || tail -20 /tmp/nf-build.log
for s in chat-opening-wait window-reattach-flight chat-transcript-motion topic-visited-first-frame tab-switch-instant chat-tail-first chat-empty-reload chat-first-send-smooth chat-composer-motion; do
  echo "=== $s"
  timeout 400 npx playwright test tests/e2e/$s.spec.ts --reporter=line --retries=1 --workers=1 2>&1 | grep -aE "\[opening\]|[0-9]+ (passed|failed|flaky|skipped)|Error:|^.{0,12} [0-9]+\) " | grep -v "BrowserS\|browser rest" | tail -30
done
