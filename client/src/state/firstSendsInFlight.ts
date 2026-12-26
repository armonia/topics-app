/**
 * The drafts whose first message is on its way to a topic, in this page. Apart
 * from `pendingFirstSend.ts` because `draftPane.ts` asks too: a chat that is
 * sending has an empty field and is not an empty chat.
 */
export const firstSendsInFlight = new Set<string>();
