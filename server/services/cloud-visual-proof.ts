/**
 * The pictures of a cloud delivery: how the session sends them back, and what
 * happens when a card that asked for them returns without (25/12/2026, card
 * 170399c5: delivered saying «the images I sent you», with none on the card).
 *
 * The session has no way to write to this board, so the pictures travel on the
 * delivery branch: added under `PROOF_DIR` in a commit, removed in the next one.
 * The origin reads them from the branch's history (`delivery-bundle.ts`).
 */

export const PROOF_DIR = ".topics-proof";

/** What a cloud session is told when its card asks for pictures. */
export const PROOF_INSTRUCTIONS =
  `Questa card chiede una prova per immagini, e le immagini arrivano sulla card SOLO dal ramo: fai gli scatti (qui hai un browser), salvali in \`${PROOF_DIR}/\` (png, jpg o webp), ` + // allow-italian: prompt text the cloud agent reads
  `committali con \`git add -f ${PROOF_DIR}\`, poi toglili in un commit successivo (\`git rm -r ${PROOF_DIR}\`) e fai push di entrambi: la board li legge dalla storia del ramo. ` + // allow-italian: prompt text the cloud agent reads
  "Una consegna senza immagini non entra in review."; // allow-italian: prompt text the cloud agent reads

/** The first words of the note a delivery without pictures leaves: it is also how those rounds are counted. */
export const NO_PICTURES_NOTE = "Consegna dal cloud non entrata in review: mancano le immagini"; // allow-italian: board comment text

/** The reason the session reads before its second round. */
export function noPicturesMessage(): string {
  return `${NO_PICTURES_NOTE}.\n\n${PROOF_INSTRUCTIONS}`;
}

/** The line on a card that leaves the cloud after a second round without pictures. */
export function noPicturesMoveNote(machineName: string): string {
  return `${NO_PICTURES_NOTE} per la seconda volta da «${machineName}»: la card torna in coda e passa a una macchina con browser.`; // allow-italian: board comment text
}

export function noPicturesParkReason(): string {
  return `${NO_PICTURES_NOTE} per la seconda volta, e nessuna macchina online ha un browser e quello che la card chiede; serve una persona.`; // allow-italian: board comment text
}

/** How long the cloud stays skipped for a card that came back twice without pictures. */
export const NO_PICTURES_SKIP_MS = 7 * 24 * 60 * 60_000;

interface ProofComment { author?: string | null; kind?: string | null; origin?: string | null; content: string; media?: readonly string[] | null; messageId?: string | null }

const PICTURE = /\.(png|jpe?g|webp|gif|webm|mp4|mov)$/i;

/** Whether a picture came back from a run: an attachment mirrored from the node, never one a person added as a reference. */
export function returnedPictures(comments: readonly ProofComment[]): boolean {
  return comments.some((c) => !!c.messageId && !!c.media?.some((m) => PICTURE.test(m)));
}

/** Rounds without pictures since a person last spoke: a person's word gives the card its rounds again. */
export function picturelessRounds(comments: readonly ProofComment[], isPersonWord: (c: ProofComment) => boolean): number {
  let n = 0;
  for (let i = comments.length - 1; i >= 0 && !isPersonWord(comments[i]!); i--) {
    if (comments[i]!.author === "system" && comments[i]!.content.startsWith(NO_PICTURES_NOTE)) n += 1;
  }
  return n;
}
