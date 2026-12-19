# Node refusal for a blocking copy is no longer read as a silent node

## Perché
- A card kept trying to start on a node every 5 minutes for hours with the note "node does not answer". The node was alive: it refused to replace an old copy of the card (409 `blocks_live_dependent`, KANBAN-77 guard) because a card born only on the node waited on that copy.
- The dispatcher classified that 409 as a generic error and retried forever.

## Cosa cambia
- The dispatcher recognises the 409 as `blocked_copy`: the card gets a note naming the blocking card and leaves that machine (overflow skip), instead of retrying on it.
- When the blocking card exists only on the node (no dependent started on the node, absent from the primary board), the replacement repoints its blocker to the new copy instead of refusing. Pause, base branch, fetch and bundle checks run before the dependents are detached.

## Fuori
- Changes to the KANBAN-77 guard itself for cards that exist on the real board.
