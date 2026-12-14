/**
 * Decide-yourself check: a final report that ends with a question to the person is sent back to the agent
 * unless the question touches money, a public audience, something irreversible, real people or a login.
 * Technical choices belong to the agent. Pure text logic, used by the turn-end hook of jcode.
 */
const QUOTED = /«[^»\n]*»|“[^”\n]*”|"[^"\n]*"|`[^`\n]*`/g;
const RESERVED =
  /\b(spesa|spend\w*|costo|costa|costare|costi|pagare|pagamento|abbonamento|budget|prezzo|euro|€|\$|cost|pay\w*|price|billing|subscription)\b|[€$]\s?\d|\d\s?(€|\$|eur\b)|\b(pubblic\w*|public|publish\w*|pubblicare|deploy\w*|rilasci\w*|release|produzione|production|prod|push\w*|invi(are|o|a)\b|manda\w*|send|email|mail|post(are)?|social|cliente|clienti|customers?)\b|\b(irreversibil\w*|irreversible|cancell\w*|elimin\w*|delete\w*|drop\w*|distrugg\w*|force[- ]push|non si annulla|cannot be undone)\b|\b(person[ae]|persone|dati personali|real people|personal data|utent[ei]|users?|collega|colleghi)\b|\b(login|accesso|password|passkey|2fa|otp|token|credential\w*|credenzial\w*|account|captcha)\b/i;

// Questions the person's rules allow: an interpretation check ("I read 2 as X: right?") and the
// numbered choices under a "Da decidere" heading. Looked for in the last lines of the report.
const ALLOWED =
  /\bda decidere\b|\bdecisions? needed\b|\bl'ho intes[ao]\b|\bho inteso\b|\bho capito\b|\bi (read|understood|took)\b|\bok \/ ok ma\b|^\s*\d+[.)]\s/im;

/** The question that ends the report when it is a technical choice left to the person, else null. */
export function decideYourselfQuestion(text: string): string | null {
  const lines = text
    .replace(QUOTED, "")
    .split("\n")
    .map((l) => l.trim().replace(/[*_ ]+$/, ""))
    .filter(Boolean);
  const last = lines.at(-1);
  if (!last || !last.endsWith("?")) return null;
  if (RESERVED.test(lines.slice(-3).join(" "))) return null;
  if (ALLOWED.test(lines.slice(-6).join("\n"))) return null;
  const sentence = last.split(/(?<=[.!:])\s+/).at(-1) ?? last;
  return sentence;
}
