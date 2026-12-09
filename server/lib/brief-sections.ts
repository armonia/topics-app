/**
 * Deterministic tail of a scheduled brief: a list of commands whose output is
 * appended after the agent's text. Nothing here is specific to one person: the
 * list lives in a settings file the user owns (default: no sections).
 *
 * File shape: { "sections": [ { "name": "tasks", "command": "my-tool --short", "timeoutSec": 30 } ] }
 * A section that fails, times out or prints nothing is skipped silently.
 */
export interface BriefSection {
  name: string;
  command: string;
  timeoutSec: number;
}

export const DEFAULT_SECTION_TIMEOUT_SEC = 30;

export function parseSections(raw: unknown): BriefSection[] {
  const list = (raw as { sections?: unknown } | null)?.sections;
  if (!Array.isArray(list)) return [];
  const out: BriefSection[] = [];
  for (const item of list) {
    const s = item as Partial<BriefSection> | null;
    if (!s || typeof s.command !== "string" || !s.command.trim()) continue;
    const timeoutSec = typeof s.timeoutSec === "number" && s.timeoutSec > 0 ? s.timeoutSec : DEFAULT_SECTION_TIMEOUT_SEC;
    out.push({ name: typeof s.name === "string" && s.name ? s.name : s.command, command: s.command, timeoutSec });
  }
  return out;
}

export type SectionRunner = (command: string, timeoutSec: number) => Promise<{ code: number; stdout: string }>;

/** Runs every section in order and returns the blocks that printed something. */
export async function collectSections(sections: BriefSection[], run: SectionRunner): Promise<string[]> {
  const blocks: string[] = [];
  for (const s of sections) {
    try {
      const r = await run(s.command, s.timeoutSec);
      const text = r.stdout.trim();
      if (r.code === 0 && text) blocks.push(text);
    } catch {
      // A broken section must never take the whole brief down.
    }
  }
  return blocks;
}
