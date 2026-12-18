# Cloud pace brake: a held card leaves the cloud

## Why
- Cards pinned on the cloud while its pace brake was on sat waiting for other machines to have room.

## What changes
- A card held on the pace brake for more than N minutes loses its machine, gets a note and returns to the queue; it is not sent back to the cloud while the brake holds. Requirement: MACHINE-50.

## Bar
- `bun test server/services/task-dispatcher-remote-node-wait.test.ts` exits 0.
