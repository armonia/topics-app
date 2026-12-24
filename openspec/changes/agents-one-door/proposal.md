# One door to the agents

## What

The column's «Agents» and «Automations» rows become one. Its page has four kinds of place: «Now», the automations, the channels, a page for each agent. The hub's jobs and Topics' own become one list, by project (`client/src/lib/automationList.ts`); the channels get a list of their own, by project (`client/src/lib/channelRows.ts`).

## Why

The same things were in ten places: two lists of automations, three calendars, four boxes of problems, a tree of channels three clicks deep. A person asks four questions (what waits for me, what is broken, who works, what comes next) and had to open several pages for each.

## What stays

Every command and every reading of the old pages, as listed in the page's own specs. The old links, the palette, the tray and a tab saved before open the matching place.

Req: AGENTS-ONE-DOOR-01
Req: AGENTS-ONE-DOOR-02
Req: AGENTS-ONE-DOOR-03
