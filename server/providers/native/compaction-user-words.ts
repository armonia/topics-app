import type { AgentMessage } from "./agent-loop";
import { headUnits } from "../../lib/code-points";

/** The notice left on the initial request when turns have been cut away. */
export function droppedNotice(n: number, recentUser: string[] = []): string {
  const base = `\n\n[${n} earlier messages of this conversation were removed to fit the context window. `
    + `What came before is gone: ask again for anything you need from it.]`;
  if (!recentUser.length) return base;
  // The person's own words from the removed part, verbatim: a term they used
  // (an abbreviation, a name) was read in the wrong sense once it was gone and
  // they had to repeat it. Re-read these BEFORE asking them to clarify.
  const quoted = recentUser.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return `${base}\n[The last ${recentUser.length} messages the person wrote in the removed part, verbatim. `
    + `Re-read them before you ask for any clarification: the answer is probably there.\n${quoted}]`;
}


/** How many of the person's messages from a removed stretch are quoted back. */
export const RECOVERED_USER_MESSAGES = 3;
const RECOVERED_USER_CHARS = 300;

/** The plain text the person typed in one message; tool results and empty turns give nothing. */
function userTypedText(m: AgentMessage): string {
  if (m.role !== "user") return "";
  if (typeof m.content === "string") return m.content.trim();
  return m.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n").trim();
}

/** The last few things the person said inside `removed`, each clipped. */
export function recentUserWords(removed: AgentMessage[]): string[] {
  const texts = removed.map(userTypedText).filter((t) => t.length > 0).slice(-RECOVERED_USER_MESSAGES);
  return texts.map((t) => (t.length > RECOVERED_USER_CHARS ? `${headUnits(t, RECOVERED_USER_CHARS)}...` : t));
}

