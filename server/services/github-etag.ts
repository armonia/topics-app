/**
 * Readers of `gh api -i` answers for the ETag cache of `conditionalApi`
 * (ci-evidence.ts): the status line and ETag out of the raw output, and the
 * slimmed body the cache keeps. Pure functions, no process spawned here.
 */

/** Splits `gh api -i` output into status line, headers and body. */
export function splitIncluded(out: string): { status: number; etag: string | null; body: string } {
  const text = out.replace(/\r\n/g, "\n");
  const cut = text.indexOf("\n\n");
  const head = cut < 0 ? text : text.slice(0, cut);
  const body = cut < 0 ? "" : text.slice(cut + 2);
  const status = Number(head.match(/^HTTP\/\S+\s+(\d{3})/)?.[1] ?? 0);
  const etag = head.match(/^etag:\s*(.+)$/im)?.[1]?.trim() ?? null;
  return { status, etag, body };
}

/**
 * The cached copy keeps only what the readers look at. A runs page carries a
 * `repository` and `head_repository` object per run (most of its ~100 KB) and a
 * jobs page a full record per step: nested objects of each listed item are
 * dropped and steps keep name, status and conclusion. Same answer for every
 * reader (GithubRun, GithubJob, main-ci-watch), a fraction of the memory.
 */
export function slimBody(body: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return body; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
  const page = parsed as Record<string, unknown>;
  for (const field of ["workflow_runs", "jobs"]) {
    const list = page[field];
    if (!Array.isArray(list)) continue;
    page[field] = list.map((item) => {
      if (!item || typeof item !== "object") return item;
      const kept: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
        if (k === "steps" && Array.isArray(v)) {
          kept.steps = v.map((st: Record<string, unknown>) => ({ name: st?.name, status: st?.status, conclusion: st?.conclusion }));
        } else if (!v || typeof v !== "object" || Array.isArray(v)) kept[k] = v;
      }
      return kept;
    });
  }
  return JSON.stringify(page);
}
