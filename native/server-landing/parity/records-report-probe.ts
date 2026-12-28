/**
 * What a probe says about the reports, in the shape the Rust driver answers.
 * Run as a script (`bun records-report-probe.ts '<json>'`) it does so in a
 * process born with its own PATH.
 */
import { checkReport, extractClaims, type BoardLinks, type RepoProbe } from "../../../server/services/deliveryReportChecks";
import { probeForRoot } from "../../../server/services/deliveryReportProbe";

export interface Scene {
  root: string;
  reports: string[];
  knownRoots?: string[];
  home?: string;
  knownIds?: string[];
  board?: { selfId: string; blockedBy: [string, string | null][] };
  prepare?: boolean;
}

export const boardOf = (board: Scene["board"]): BoardLinks | undefined =>
  board && { selfId: board.selfId, blockedBy: new Map(board.blockedBy) };

export function describeProbe(probe: RepoProbe, scene: Scene) {
  const known = scene.knownIds && new Set(scene.knownIds);
  const shas: Record<string, unknown> = {};
  const files: Record<string, boolean> = {};
  const symbols: Record<string, boolean> = {};
  const lines: Record<string, string | null> = {};
  for (const claim of scene.reports.flatMap((report) => extractClaims(report, known))) {
    if (claim.kind === "sha") {
      shas[claim.value] = {
        exists: probe.shaExists(claim.value),
        locations: probe.shaSearchLocations?.(claim.value) ?? [],
        unverifiable: probe.shaSearchUnverifiableLocations?.(claim.value) ?? [],
        offMain: probe.shaOffMain?.(claim.value) ?? null,
      };
    } else if (claim.kind === "file") {
      files[claim.path] = probe.fileMatches(claim.path);
      if (claim.line !== undefined) lines[`${claim.path}:${claim.line}`] = probe.readLine(claim.path, claim.line);
    } else if (claim.kind === "simbolo") {
      symbols[claim.name] = probe.symbolInHistory(claim.name);
    }
  }
  const migrations = [...probe.migrations()];
  return {
    findings: scene.reports.map((report) => checkReport(report, probe, known, boardOf(scene.board))),
    shas, files, symbols, lines, migrations,
    texts: Object.fromEntries(migrations.map((name) => [name, probe.readMigration(name)])),
  };
}

export async function askBun(scene: Scene) {
  const probe = probeForRoot(scene.root);
  if (scene.prepare === false) return describeProbe(probe, scene);
  const answers = await probe.prepare!(scene.reports, {
    knownRoots: scene.knownRoots,
    homeDirectory: scene.home,
    knownIds: scene.knownIds && new Set(scene.knownIds),
  });
  return describeProbe(answers, scene);
}

if (import.meta.main) console.log(JSON.stringify(await askBun(JSON.parse(process.argv[2]!) as Scene)));
