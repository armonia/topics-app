/** The first message of a cloud session: the card, the branch to push and the delivery rules. */
import type { CreateRunBody } from "../../services/node-client";
import { WAIT_INSTRUCTIONS } from "./declared-wait";
import { PROOF_INSTRUCTIONS } from "../../services/cloud-visual-proof";
import { asksVisualProof } from "../../services/visual-proof-ask";

export function sessionPrompt(body: CreateRunBody, branch: string, revision: string, bridgeSection = ""): string {
  return [
    ...(bridgeSection ? [bridgeSection, "", "---", ""] : []),
    body.text,
    body.description?.trim() ? `\n${body.description.trim()}` : "",
    "",
    "---",
    `Lavora su un ramo nuovo \`${branch}\`, creato da \`${revision}\`. Committa il lavoro e fai push di quel ramo su origin.`,
    // The cloud harness may force its own name or a suffix on a session's branch (ff0bb951): that one
    // wins. What counts is that it reaches origin, because work left only in the VM is lost (b5ab4b4c).
    "Se la tua sessione ti impone un altro nome di ramo, o un suffisso, usa quello. In ogni caso, prima di chiudere, fai push del ramo con `git push -u origin HEAD`: il lavoro che resta solo nella sessione si perde.",
    "Non aprire pull request e non toccare altri rami.",
    ...(asksVisualProof(body) ? [PROOF_INSTRUCTIONS] : []),
    // The cloud box has no settings file of ours, so the attribution is switched off by instruction: a trailer
    // would be copied into the squash message on main (the repo copies commit messages).
    "Nei messaggi di commit non aggiungere mai righe `Co-Authored-By` né «Generated with Claude Code»: se la tua configurazione le aggiunge, toglile prima del commit.", // allow-italian: prompt text the cloud agent reads
    ...(body.gitIdentity?.name || body.gitIdentity?.email
      ? [
          // Passed by the origin from its own git configuration: nothing is written in this code.
          `Prima di committare imposta l'identità git: \`git config user.name ${JSON.stringify(body.gitIdentity.name)}\` e \`git config user.email ${JSON.stringify(body.gitIdentity.email)}\` (oppure GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME e GIT_COMMITTER_EMAIL con gli stessi valori). Ogni commit deve avere quell'autore, mai un altro.`, // allow-italian: prompt text the cloud agent reads
        ]
      : []),
    WAIT_INSTRUCTIONS,
    "Chiudi con un riassunto breve: cosa hai cambiato e come l'hai verificato.",
  ].join("\n");
}
