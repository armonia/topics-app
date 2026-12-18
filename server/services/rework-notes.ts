/**
 * The first words of the notes the server itself writes on a card when it
 * sends the work back (or puts it back in the queue) without a person asking.
 *
 * One place, because two readers count them by their opening words: the writers
 * below build their note from these constants, and the system health list
 * (`server/system/consistency-read.ts`) counts the comments that start with them. A
 * rewording in a writer that did not touch this file would make the count read
 * zero without anything failing.
 *
 * The red-bar note (`RED_BOUNCE_NOTE`) lives in `red-bounce.ts`, where its own
 * bounce counter reads it.
 */

/** The server restarted while the card ran on a node: the card goes back in the queue. */
export const SERVER_RESTART_NOTE = "Il server è ripartito mentre questa card girava su un nodo"; // allow-italian: the agent-facing wording is the data
/** Merging main into the branch failed before the checks could start. */
export const REALIGN_FAILED_NOTE = "**Riallineamento su main fallito"; // allow-italian: the agent-facing wording is the data
/** Main was merged into the branch and the static gate is red. */
export const MERGED_GATE_RED_NOTE = "**Main fuso nel ramo"; // allow-italian: the agent-facing wording is the data
/** The card turned out heavy only after it had started, so it goes back in the queue. */
export const HEAVY_FOUND_LATE_NOTE = "Questo task è PESANTE"; // allow-italian: the agent-facing wording is the data
/** The automatic checks stopped the delivery. */
export const DELIVERY_STOPPED_NOTE = "Consegna fermata dai controlli automatici"; // allow-italian: the agent-facing wording is the data
