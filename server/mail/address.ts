/**
 * THE ADDRESS IN A HEADER, read as RFC 5322 reads it.
 *
 * A display name can hold anything that looks like an address: inside quotes
 * (`"Billing <billing@example.com>" <attacker@example.org>`) or inside a comment
 * (`Billing (<billing@example.com>) <attacker@example.org>`). Comments and quoted
 * strings are removed first, so only the real address is left to read. A From
 * with more than one address, or with anything that does not parse, gives no
 * address at all: a sender nobody can name matches nothing.
 */

const ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+$/;

/** The header without comments (nested, with escapes) and quoted strings; null when one is left open. */
function withoutCommentsAndQuotes(value: string): string | null {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\" && (quoted || depth > 0)) { i++; continue; }
    if (quoted) { if (ch === '"') { quoted = false; out += " "; } continue; }
    if (depth > 0) {
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) out += " ";
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === "(") { depth = 1; continue; }
    if (ch === ")") return null;
    out += ch;
  }
  return quoted || depth > 0 ? null : out;
}

/** One `Name <addr>` or `addr`, lowercased; null when it is not exactly one well-formed address. */
function one(part: string): string | null {
  const text = part.trim();
  const angle = /^[^<>]*<([^<>]+)>$/.exec(text);
  const address = (angle ? angle[1]! : text).trim().toLowerCase();
  return ADDRESS.test(address) ? address : null;
}

/** Every address of a list header (`To`, `Cc`); the parts that do not parse are left out. */
export function addressesOf(value: string): string[] {
  const bare = withoutCommentsAndQuotes(value);
  if (bare === null) return [];
  return bare.split(",").map(one).filter((address): address is string => !!address);
}

/** The single address of a `From`, lowercased; "" when there is none, more than one, or it does not parse. */
export function senderAddressOf(value: string): string {
  const bare = withoutCommentsAndQuotes(value);
  if (bare === null) return "";
  const parts = bare.split(",").filter((part) => part.trim());
  if (parts.length !== 1) return "";
  return one(parts[0]!) ?? "";
}

/** The domain of an address, lowercased; "" when it has none. */
export function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 0 ? "" : address.slice(at + 1).trim().toLowerCase();
}
