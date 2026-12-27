/**
 * A free answer that is, or is asked to be, a password, a code or a key is
 * never written to the device (OPENQ-13). A false match costs one draft that
 * does not survive a reload.
 */

/** The question asks for one. */
const ASKS_SECRET = /pass(word|wd|phrase|code)|parola d'ordine|\b(pin|otp|2fa|cvv|token|secrets?|segreto|credentials?|credenziali)\b|\bapi[ _-]?key\b|\b(private|secret) key\b|\bchiave (api|privata|segreta|ssh|di accesso)\b|\b(verification|recovery|security|access|one-time) codes?\b|\bcodice (di (verifica|accesso|recupero|sicurezza)|otp|2fa|segreto)\b/i;

/** The text has the shape of one: a vendor token, a private key, `password: x`, a numeric code. */
const LOOKS_SECRET = /\b(gh[pousr]_|github_pat_|sk-|xox[abprs]-|AKIA|AIza|glpat-|npm_|eyJ)[A-Za-z0-9_.-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY|\b(password|passwd|pwd|pin|otp|token|secret|api[_-]?key)\s*[:=]\s*\S|^\s*\d{6,8}\s*$/i;

/** One long word mixing cases, digits and signs: a generated password. Paths and addresses are not. */
const GENERATED = (word: string): boolean =>
  word.length >= 12 && !/[\s/\\]/.test(word) && /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word) && /[^A-Za-z0-9._-]/.test(word);

export const holdsSecretAnswer = (question: string, text: string): boolean =>
  ASKS_SECRET.test(question) || LOOKS_SECRET.test(text) || GENERATED(text.trim());
