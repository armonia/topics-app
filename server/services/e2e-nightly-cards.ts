/**
 * THE CARDS OF A RED E2E NIGHTLY, pure.
 *
 * The nightly runs what the merge queue leaves out, so a red there is seen by nobody else. It used
 * to report in an issue, one comment a night, and stayed red from 17/11 to 30/12 with 42 comments.
 * Now it writes its outcome to `nightly-red.json` on the `ci-state` branch
 * (.github/workflows/e2e-nightly.yml, scripts/e2e-failed-titles.ts) and the board opens one card
 * per red spec file.
 */

export interface NightlyState {
  runId: string;
  url: string;
  sha: string;
  /** ISO start of the run: a card closed after it was not measured by this night. */
  at: string;
  result: "success" | "failure";
  reds: Array<{ file: string; line: number; title: string }>;
}

export interface NightlyCard {
  /** The cause: one spec file, the same across nights. */
  fingerprint: string;
  /** This night's sighting of it. */
  key: string;
  title: string;
  description: string;
  bar: string;
  /** The red tests of this night, `line > title`. */
  tests: string[];
}

export function parseNightly(text: string | null): NightlyState | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text) as Partial<NightlyState>;
    if (!s.runId || !s.at || !Array.isArray(s.reds) || (s.result !== "success" && s.result !== "failure")) return null;
    return { runId: s.runId, url: s.url ?? "", sha: s.sha ?? "", at: s.at, result: s.result, reds: s.reds };
  } catch {
    return null;
  }
}

export function nightlyCards(projectId: string, state: NightlyState | null): NightlyCard[] {
  if (!state || state.result === "success") return [];
  const byFile = new Map<string, string[]>();
  for (const r of state.reds) {
    const tests = byFile.get(r.file) ?? [];
    tests.push(`${r.file}:${r.line} > ${r.title}`);
    byFile.set(r.file, tests);
  }
  const where = `Run: ${state.url} (commit \`${state.sha.slice(0, 10)}\`)`;
  const card = (file: string, title: string, lines: string[], tests: string[], bar: string): NightlyCard => {
    const fingerprint = `e2e-nightly:${projectId}:${file}`;
    return { fingerprint, key: `${fingerprint}:${state.runId}`, title, description: lines.join("\n\n"), bar, tests };
  };
  // Red with no red test: a shard died, a budget step failed, or the run never started.
  if (byFile.size === 0) {
    return [card(
      "(no test)",
      "Notturna e2e rossa senza un test rosso: riparare il giro",
      ["La notturna e2e è fallita e nessun test risulta rosso: uno shard morto, un passo di budget, o il giro non è partito.", where],
      [],
      "Una notturna su main finisce verde, o i suoi rossi hanno nome.",
    )];
  }
  return [...byFile].map(([file, tests]) => card(
    file,
    `Rosso nella notturna e2e: ${file}`,
    [
      `La notturna e2e (suite completa, ciò che la merge queue non esegue) ha rossi in \`tests/e2e/${file}\`:`,
      tests.map((t) => `- \`${t}\``).join("\n"),
      where,
      "Cura la causa: un difetto del prodotto si corregge nel prodotto. Niente prove tolte, niente tempi o soglie alzati.",
    ],
    tests,
    `I test di \`tests/e2e/${file}\` elencati sono verdi in una notturna, senza prove tolte né soglie alzate.`,
  ));
}
