/**
 * WHAT A QUESTION FOR A PERSON MAY NOT HOLD: forms only an agent reads. Refused in the one-sentence fields of a card's
 * question and in a question asked in a chat (`ask_open_question`, `ask_user_question`), whatever its length.
 */

/** Names of products that look like a file. */
const NOT_A_FILE = ["node.js", "next.js", "vue.js", "three.js", "nuxt.js", "express.js", "chart.js"];
const CODE_FILE = /\b[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|rb|go|java|kt|swift|sh|zsh|sql|json|jsonl|toml|yaml|yml|md|css|scss|html|cpp|plist|lock|env)\b/gi;
const HEX_RUN = /\b(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{7,40})\b/gi;

/** Each form with the same question said so that a person can read it. */
const FORMS: readonly { what: string; find: (text: string) => string | undefined; instead: string }[] = [
  { what: "a command in backticks", find: (t) => /`[^`]*`?/.exec(t)?.[0], instead: "«Rilancio le prove?» rather than «Lancio `bun test`?»" },
  { what: "a card or pull request number", find: (t) => /#\d+|\b(?:PR|pull request|card|issue)\s*#?\d+\b/i.exec(t)?.[0], instead: "«Unisco la modifica dei colori?» rather than «Unisco la #437?»" },
  { what: "a hash or an id", find: (t) => t.match(HEX_RUN)?.find((w) => /\d/.test(w) && /[a-f]/i.test(w)), instead: "«Torno alla versione di ieri?» rather than «Torno a 9f86d08?»" },
  { what: "a file path", find: (t) => /(?:^|[\s("'«“[])((?:~\/|\/)[\w.~-]+)/.exec(t)?.[1], instead: "«Cancello le copie vecchie sul server?» rather than «Cancello /srv/copie?»" },
  { what: "a code file name", find: (t) => t.match(CODE_FILE)?.find((w) => !NOT_A_FILE.includes(w.toLowerCase())), instead: "«Cambio le regole dei permessi?» rather than «Cambio permissions.ts?»" },
];

/** The first form `text` holds, said with a readable rewrite; null when it holds none. */
export function formRefusal(text: string): string | null {
  for (const form of FORMS) {
    const found = form.find(text);
    if (found !== undefined) return `holds ${form.what} («${found}»). The person reads this on its own: say what the thing is, ${form.instead}.`;
  }
  return null;
}
