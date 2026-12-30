#!/bin/bash
# With the cure and without it: first the file before the cure, then the cure.
export PATH="$HOME/.bun/bin:$PATH"
bun install --frozen-lockfile --ignore-scripts > /dev/null 2>&1; npm rebuild node-pty > /dev/null 2>&1; bun run scripts/fix-node-pty-exec-bit.ts > /dev/null 2>&1
(cd client && bun install --frozen-lockfile > /dev/null 2>&1)
npx playwright install chromium webkit 2>&1 | tail -2
export CHROMIUM_PATH="$(find "$HOME/.cache/ms-playwright" -maxdepth 3 -type f -name chrome -path '*chrome-linux*' | sort -V | tail -1)"
again() { echo "--- reload from the local copy, $1"; npx playwright test tests/e2e/topic-visited-first-frame.spec.ts --project=chromium -g "al ricarico i messaggi arrivano dalla copia locale" --repeat-each=8 --reporter=line --retries=0 --workers=1 2>&1 | grep -aE "[0-9]+ (passed|failed)|seq=" | cut -c1-420 | sort -u | tail -8; }
run() { bun run build:client > /tmp/nf-build.log 2>&1 || tail -20 /tmp/nf-build.log; echo "=== $1"; npx playwright test tests/e2e/chat-opening-wait.spec.ts --reporter=line --retries=0 --workers=1 2>&1 | grep -aE "\[opening\]|[0-9]+ (passed|failed)|Error:|^.{0,12} [0-9]+\) " | tail -40; }
run WITH
again WITH
cp client/src/index.css /tmp/nf-index.css; cp client/src/components/Chat/MessageList.tsx /tmp/nf-list.tsx
sed 's/animation: lateRows .*/animation: none;/' /tmp/nf-index.css > client/src/index.css
grep -v "waitingForFirstRows ? () => { openedAtRef" /tmp/nf-list.tsx > client/src/components/Chat/MessageList.tsx
run WITHOUT
again WITHOUT
cp /tmp/nf-index.css client/src/index.css; cp /tmp/nf-list.tsx client/src/components/Chat/MessageList.tsx
