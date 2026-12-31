/**
 * @covers E2E-ISO-01 @covers BOOT-NONFATAL-01
 *
 * TWO RULES BORN OF THE SAME INCIDENT (25/08/2026), and neither of them had a
 * line of coverage.
 *
 * Out of four e2e shards, one died AT BOOT with an ENOENT on the rename of
 * `data/usage/summary.json.tmp.<pid>.<ts>`, and 253 tests never started. Behind
 * it were three defects in a row; the two kept here are the ones about STARTUP
 * and ISOLATION (the third, the destructive cleanup, lives in
 * `server/usage/store-tmp-cleanup.test.ts`).
 *
 * WHY ONE HALF IS STRUCTURAL. Proving "the server starts even if the summary
 * cannot be written" for real means booting a server on a broken disk: the kind
 * of rig that costs more than it defends. The house already carries this
 * compromise in `scripts/start-prod-backoff.test.ts`, and the rule that keeps it
 * from being vacuous is the same: what gets asserted is the SHAPE that makes the
 * defect impossible, and the catch is required to SAY something — a startup that
 * swallows in silence is how the defect comes back unseen.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resolveDataDir, resolveStateDir } from "../../scripts/lib/state/data-dir";
import { dataDirForPort } from "../e2e/helpers/test-server";
import { E2E_DEFAULT_PORT } from "../e2e/helpers/worktree-port";
import { readServerSource } from "../helpers/server-source";

const ROOT = join(import.meta.dir, "..", "..");
const START_TEST_SERVER = readFileSync(join(ROOT, "scripts/start-test-server.sh"), "utf8");
const SERVER_TS = readServerSource();

describe("E2E-ISO-01 · il banco non scrive nella cartella viva", () => {
  test("resolveStateDir onora TOPICS_DATA_DIR invece della cartella del repo", () => {
    const dedicated = join(tmpdir(), `topics-iso-${process.pid}-${Date.now()}`);
    expect(resolveStateDir(ROOT, { TOPICS_DATA_DIR: dedicated } as NodeJS.ProcessEnv)).toBe(dedicated);
  });

  test("e onora anche DATA_DIR: era l'altro nome, ora entra dalla stessa porta", () => {
    const dedicated = join(tmpdir(), `topics-iso-${process.pid}-${Date.now()}-vecchio`);
    expect(resolveStateDir(ROOT, { DATA_DIR: dedicated } as NodeJS.ProcessEnv)).toBe(dedicated);
  });

  test("IL DIFETTO, chiuso: senza NESSUNA delle due un test non apre il REPO, esplode", () => {
    // It used to fall silently onto the live state; now `resolveStateDir` itself
    // recognises `bun test` (even with NODE_ENV empty) and refuses.
    expect(() => resolveStateDir(ROOT, {} as NodeJS.ProcessEnv)).toThrow(/live state dir/);
  });

  test("la radice dati del banco e' CANONICA da entrambe le porte d'ingresso", () => {
    // `${APP_DATA_DIR}/workspace` hangs off this directory, and the server does
    // not spell a project the same way twice: reached by bare name it keeps the
    // raw path of the workspace scan, reached by absolute path it goes through
    // `canonicalProjectPath`. On macOS `/tmp` is a link to `/private/tmp`, so a
    // raw root makes the same folder answer under two names — PROJCMD-4 asserted
    // one and got the other, on both benches, while CI (real `/tmp`) stayed green.
    const root = realpathSync("/tmp");
    expect(dataDirForPort(E2E_DEFAULT_PORT)).toBe(`${root}/topics-test-data`);
    expect(dataDirForPort(13805)).toBe(`${root}/topics-test-data-13805`);
    // The shell fallback is the OTHER door into the same bench: a literal here
    // would put a hand-started server on a different spelling of one directory.
    expect(
      START_TEST_SERVER.includes("TMP_ROOT=\"$(cd /tmp && pwd -P)\""),
      "start-test-server.sh non risolve piu' la radice: il default torna grezzo",
    ).toBe(true);
  });

  test("start-test-server.sh isola con una variabile sola, e non ha piu' bisogno del ponte", () => {
    const lines = START_TEST_SERVER.split("\n");
    const data = lines.find((l) => l.trim().startsWith("export DATA_DIR="));
    expect(data, "sparita la riga che isola i dati del banco").toBeDefined();
    const bridge = lines.find((l) => l.trim().startsWith("export TOPICS_DATA_DIR="));
    expect(
      bridge,
      "la riga-ponte e' tornata: se serve, l'unificazione in scripts/lib/state/data-dir.ts si e' rotta",
    ).toBeUndefined();
  });

  test("il banco resta isolato con il SOLO DATA_DIR, che e' la prova dell'unificazione", () => {
    // resolveStateDir creates it: under this test's temp folder, which goes when the file is over.
    const dataDir = join(tmpdir(), "topics-test-data-13334");
    const env = { DATA_DIR: dataDir } as NodeJS.ProcessEnv;
    expect(resolveStateDir(ROOT, env), "topics.json, uploads/, messages/ finirebbero nel repo vivo").toBe(dataDir);
    expect(resolveDataDir(resolveStateDir(ROOT, env), env), "data/usage/ condivisa fra shard").toBe(dataDir);
  });
});

describe("BOOT-NONFATAL-01 · un file rigenerabile non decide se l'app parte", () => {
  test("rebuildSummary() all'avvio sta dentro un try", () => {
    const line = SERVER_TS.split("\n").find((l) => l.includes("rebuildSummary()"));
    expect(line, "la chiamata di avvio e' sparita o si e' spostata").toBeDefined();
    expect(line!.trim(), "una chiamata nuda qui uccide il server sul disco pieno").toStartWith("try {");
  });

  test("e il catch DICE cosa non e' riuscito, invece di ingoiare", () => {
    const i = SERVER_TS.split("\n").findIndex((l) => l.includes("rebuildSummary()"));
    const catchLine = SERVER_TS.split("\n")[i + 1] ?? "";
    expect(catchLine, "manca il catch subito dopo").toContain("catch");
    expect(
      /console\.(error|warn|log)/.test(catchLine),
      "un catch muto e' come il difetto torna senza farsi vedere",
    ).toBe(true);
  });
});
