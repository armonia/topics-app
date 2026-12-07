/**
 * Turns a section of a markdown proposals file into board card specs, so a
 * nightly reflection job can open one card per finding without a person
 * copying lines by hand.
 *
 * Section shape (the heading text is chosen by the caller):
 *   ## Findings
 *   - some-key | Card title | optional detail
 * One card per key: the key becomes the idempotency key, so a rerun of the
 * same night never opens a second card.
 */
export interface ProposalCard {
  key: string;
  title: string;
  detail: string;
}

export function slugKey(raw: string): string {
  return raw.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

export function parseProposalSection(markdown: string, heading: string): ProposalCard[] {
  const lines = markdown.split(/\r?\n/);
  const wanted = heading.trim().toLowerCase();
  const out: ProposalCard[] = [];
  const seen = new Set<string>();
  let inside = false;
  for (const line of lines) {
    const h = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (h) {
      inside = h[1]!.trim().toLowerCase() === wanted;
      continue;
    }
    if (!inside) continue;
    const m = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!m) continue;
    const [rawKey, title, ...rest] = m[1]!.split("|").map((p) => p.trim());
    const key = slugKey(rawKey ?? "");
    if (!key || !title || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, title, detail: rest.join(" | ") });
  }
  return out;
}
