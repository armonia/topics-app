/**
 * A card that asks for a proof by pictures: who reads it (overflow, Mac bridge,
 * cloud launch, landing gate) reads it here.
 */

/** Words that make a nearby before/after a pair of pictures: without one it may be two timings or two counts. */
const IMAGE_WORD = String.raw`\b(?:screen ?shots?|screens?|photos?|pictures?|images?|visual(?:ly)?|visiv[aeio]|videos?|captures?|cattur[ae]|side[- ]by[- ]side|affianc(?:a|are|at[aeio])|foto|immagin[ei]|schermat[ae]|(?:375|390|1440)(?:px)?)\b`; // allow-italian: the words a card is written with
const BEFORE_AFTER = String.raw`\b(?:prima\s*(?:\/|e)\s*(?:il\s+)?dopo|before\s*(?:\/|and)\s*after)\b`; // allow-italian: the words a card is written with
/** Pictures to be compared: «immagini di confronto», "comparison screenshots". */
const COMPARISON = String.raw`\b(?:screen ?shots?|screens?|photos?|pictures?|images?|foto|immagin[ei]|schermat[ae])\s+(?:di\s+|per\s+il\s+)?confronto\b|\bconfronto\s+visivo\b|\b(?:comparison|side[- ]by[- ]side)\s+(?:screen ?shots?|photos?|pictures?|images?)\b`; // allow-italian: the words a card is written with
/** How far on the same line an image word may sit from the before/after it explains. */
const NEAR = String.raw`[^\n]{0,40}?`;

const VISUAL_PROOF_TEXT = new RegExp([
  String.raw`\bscreen ?shots?\b|visual[- ]proof|prova visiva`, // allow-italian: the words a card is written with
  COMPARISON,
  `${IMAGE_WORD}${NEAR}${BEFORE_AFTER}`,
  `${BEFORE_AFTER}${NEAR}${IMAGE_WORD}`,
  String.raw`\b(?:a|at)\s+1440\b.{0,20}\b375\b`,
  String.raw`\b(?:foto|immagini|screens?)\s+(?:prima|before)\b`, // allow-italian: the words a card is written with
].join("|"), "i");

/**
 * What one screenshot of a public page cannot give: two states, two widths, a
 * page that exists only on a branch or on a local server, a video.
 */
const BEYOND_ONE_SHOT = new RegExp([
  COMPARISON,
  String.raw`\bconfront\w*|\bcompar\w*`, // allow-italian: the words a card is written with
  BEFORE_AFTER,
  String.raw`\b(?:foto|immagini|screens?)\s+(?:prima|before)\b`, // allow-italian: the words a card is written with
  String.raw`\b(?:375|390|768)(?:px)?\b[^\n]{0,30}\b1440(?:px)?\b|\b1440(?:px)?\b[^\n]{0,30}\b(?:375|390|768)(?:px)?\b`,
  String.raw`\b(?:ramo|branch|worktree|localhost|preview|anteprima)\b`, // allow-italian: the words a card is written with
  String.raw`\bvideos?\b`,
].join("|"), "i");

export interface VisualProofCard { text?: string | null; description?: string | null; bar?: string | null }

const allText = (c: VisualProofCard) => `${c.text ?? ""}\n${c.description ?? ""}\n${c.bar ?? ""}`;

/** Whether the card's title, description or bar ask for a proof by pictures. */
export function asksVisualProof(card: VisualProofCard): boolean {
  return VISUAL_PROOF_TEXT.test(allText(card));
}

/**
 * Whether the bridge's one action (a single shot of a public https URL) gives the
 * proof the card asks for. No URL named means the page is probably only on the branch.
 */
export function oneShotCovers(card: VisualProofCard, isPrivateHost: (host: string) => boolean): boolean {
  const text = allText(card);
  if (BEYOND_ONE_SHOT.test(text)) return false;
  return [...text.matchAll(/\bhttps:\/\/[^\s`'"<>)\]]+/g)].some((m) => {
    try { return !isPrivateHost(new URL(m[0]).hostname); } catch { return false; }
  });
}
