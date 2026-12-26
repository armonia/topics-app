/**
 * Does this text hold a key or a password? Asked of a file about to be shown or
 * attached, because a name says nothing once the file has been renamed.
 *
 * It decides whether to ASK, never whether to refuse: a miss shows a secret on
 * the screen, a false alarm costs a click. So a line that gives a value to a
 * password counts, and a page that only talks about passwords does not.
 */
import { REDACTION_RULES } from "./secret-redaction";

/** What is looked at: all a page can show as text, and the head of anything bigger. */
export const SECRET_SCAN_MAX = 2 * 1024 * 1024;

const KNOWN_TOKEN = REDACTION_RULES.find((rule) => rule.name === "known-token-prefix")!.pattern;
/** Shapes the masking of commands does not list, and a file on a disk often holds. */
const MORE_TOKENS = /\b(?:sk-proj-[\w-]{20,}|[sr]k_live_[A-Za-z0-9]{16,}|ya29\.[\w-]{20,}|hf_[A-Za-z0-9]{30,}|ASIA[0-9A-Z]{16}|AGE-SECRET-KEY-1[0-9A-Z]{20,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})|\bPuTTY-User-Key-File-/;
/** The header and what follows it: a page that quotes the header alone holds no key. */
const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n|\s){1,8}[A-Za-z0-9+/=:,.\-\\ \r\n]{24}/;
const ADDRESS_WITH_PASSWORD = /:\/\/[^\s:@/'"]{1,64}:([^\s@/'"]{3,128})@/g;

/**
 * The end of a secret's name given a value, in the ways of a shell, an ini file,
 * JSON, YAML and code. It starts from the few words that matter and the rest of
 * the name is read backwards: starting from every word took a quarter of a second
 * on two megabytes.
 */
const GIVEN = /(?:key|token|secret|password|passwd|passphrase|pass|pwd)["']?[ \t]{0,4}[:=][ \t]{0,4}(["'`]?)([^\s"'`,;]{6,512})/gi;
const SHOUTED = /^[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD)$|^(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE)$/;
const NOT_SECRET_KEY = /(?:^|_)(?:PUBLIC|PRIMARY|FOREIGN|SORT|PARTITION|CACHE|STORAGE)_KEY$/;
const SPOKEN = /(?:(?:api|access|secret|private|encryption|auth|signing)[_.-]?key|token|secret|password|passwd|passphrase|pwd|(?:^|[_.-])pass)$/i;
/** Written where a value should go: an example, a reference to the environment, a type. */
const STAND_IN = /^[<$%{[(]|process\.env|import\.meta|environ|getenv|your|example|placeholder|change[-_]?(?:me|it)|x{3,}|\*{3}|\.{3}|…|dummy|redacted|oscurato|^(?:null|none|undefined|true|false|string|required|optional|password|passwd|secret|token|admin|root|postgres|test)$|\(/i;
/** `form.password`, `config.auth.token`: where the value is read from. */
const REFERENCE = /^[a-z_$][\w$]*(?:\??\.[a-z_$][\w$]*)+$/i;

const mixed = (value: string): boolean => /\d/.test(value) && /[A-Za-z]/.test(value);

function givesASecret(name: string, value: string, code: boolean): boolean {
  if (STAND_IN.test(value) || REFERENCE.test(value) || /^[\d.]+$/.test(value)) return false;
  // Code names its own keys all day (`SORT_KEY = 'list:sort'`): there only a value made at random counts.
  if (code) return (SHOUTED.test(name) || SPOKEN.test(name)) && value.length >= 16 && mixed(value) && !/[:/]/.test(value);
  if (SHOUTED.test(name)) return !NOT_SECRET_KEY.test(name);
  return SPOKEN.test(name) && value.length >= 8 && mixed(value);
}

/** `code`: the text is a program, by its name. */
export function textHoldsSecret(text: string, code = false): boolean {
  // `search` and not `test`: these are shared with a `g`, which would remember where it stopped.
  if (text.search(KNOWN_TOKEN) >= 0 || MORE_TOKENS.test(text) || PRIVATE_KEY.test(text)) return true;
  // A file that is one long random word and nothing else is a token somebody saved.
  const alone = text.length < 1_024 ? text.trim() : "";
  if (/^[\w+/=.-]{32,512}$/.test(alone) && mixed(alone)) return true;
  for (const [, password] of text.matchAll(ADDRESS_WITH_PASSWORD)) if (!STAND_IN.test(password!)) return true;
  for (const found of text.matchAll(GIVEN)) {
    const before = /[\w.-]*$/.exec(text.slice(Math.max(0, found.index - 80), found.index))![0];
    if (givesASecret(before + /^[a-z]+/i.exec(found[0])![0], found[2]!, code)) return true;
  }
  return false;
}

/** The same of a file's bytes. What is not text (a picture, an archive) is not judged here. */
export function bytesHoldSecret(bytes: Uint8Array, code = false): boolean {
  const head = bytes.subarray(0, SECRET_SCAN_MAX);
  // Windows writes its notes in UTF-16, where every other byte is a zero.
  const wide = head[0] === 0xff && head[1] === 0xfe ? "utf-16le" : head[0] === 0xfe && head[1] === 0xff ? "utf-16be" : null;
  if (!wide && head.subarray(0, 8_192).includes(0)) return false;
  return textHoldsSecret(new TextDecoder(wide ?? "utf-8").decode(head), code);
}
