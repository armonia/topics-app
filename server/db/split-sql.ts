/**
 * The statements of a SQL script, one by one, so that each can run on its own
 * and the first that fails stops the rest. `db.exec` on the whole script does
 * not: Bun 1.4.2 drops the error of a middle statement and runs the next ones,
 * and after SQLite has rolled a transaction back they run outside it
 * (MIGRATE-ATOMIC-01).
 *
 * The boundaries are SQLite's own (`sqlite3_complete`): a `;` outside strings,
 * quoted names and comments, except inside CREATE TRIGGER, which only ends at
 * `; END ;`. Pieces holding nothing but blanks and comments are dropped.
 */
const TOKEN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?|\s+|;|\w+|[\s\S]/g;

export function splitSql(script: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let words: string[] = [];
  let previous = "";
  let beforePrevious = "";
  for (const match of script.matchAll(TOKEN)) {
    const token = match[0];
    if (/^(?:\s|--|\/\*)/.test(token)) continue;
    const word = token.toUpperCase();
    if (token === ";") {
      const trigger = words[0] === "CREATE" && (words[1] === "TRIGGER" || (/^TEMP(?:ORARY)?$/.test(words[1] ?? "") && words[2] === "TRIGGER"));
      if (trigger && !(previous === "END" && beforePrevious === ";")) {
        beforePrevious = previous;
        previous = ";";
        continue;
      }
      const end = match.index + 1;
      if (words.length) statements.push(script.slice(start, end).trim());
      start = end;
      words = [];
      previous = beforePrevious = "";
      continue;
    }
    if (words.length < 3) words.push(word);
    beforePrevious = previous;
    previous = word;
  }
  if (words.length) statements.push(script.slice(start).trim());
  return statements;
}
