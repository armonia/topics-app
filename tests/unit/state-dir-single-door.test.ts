/**
 * @covers E2E-ISO-01
 *
 * ONE DOOR TO THE STATE FOLDER, and this file is the lock on it.
 *
 * The server's mutable state used to be found by two unrelated roads that
 * nobody kept aligned: `DATA_DIR`, read straight from the environment by
 * `db.ts` and a handful of others, and `resolveStateDir()`, which looked only
 * at `TOPICS_DATA_DIR` and served fifteen call sites. Two names, two
 * populations of callers, no link.
 *
 * It cost a run. On 25/08/2026 the e2e servers exported only `DATA_DIR`: the
 * SQLite was really isolated, `topics.json`, `unread.json`, `uploads/`,
 * `context-files/`, `messages/` and `data/usage/` were not, and landed in the
 * LIVE folder. Four shards on one usage dir, an ENOENT on the rename of a temp
 * file, one server dead at boot, 253 tests never run.
 *
 * The cure of that day was a line in `start-test-server.sh` copying one
 * variable into the other. It worked, and it was a bridge, not a union: the
 * next subsystem born beside the SQLite could still read the wrong name, and no
 * gate would notice until a suite died. THIS is the gate that notices — and it
 * is why the bridge line could be removed.
 *
 * Scope: the server runtime (`server/`, `shared/`), tests excluded. Command
 * line tools under `scripts/` are OUTSIDE consumers — they locate somebody
 * else's database from the shell — so they read the variable on purpose.
 */
import { describe, test, expect } from "bun:test";
import { readFileSync, readdirSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import { envDataDir, resolveDataDir, resolveSecretsDir, resolveStateDir } from "../../server/lib/data-dir";

const ROOT = join(import.meta.dir, "..", "..");
const THE_DOOR = "server/lib/data-dir.ts";

/**
 * Any read of the two variables off any env object, comments included: plain
 * dot access (`process.env.DATA_DIR`, optional-chained), bracket access
 * (`env["DATA_DIR"]`), and destructuring (`const { DATA_DIR } = process.env`),
 * because a falsification pass with only the first form found the other two
 * slip straight through — the same door has three handles.
 */
const DOT_OR_BRACKET_READ = /\benv\?*\.(DATA_DIR|TOPICS_DATA_DIR|TOPICS_SECRETS_DIR)\b|\benv\[["'](DATA_DIR|TOPICS_DATA_DIR|TOPICS_SECRETS_DIR)["']\]/;
const DESTRUCTURE_READ = /\{[^}]*\b(?:DATA_DIR|TOPICS_DATA_DIR|TOPICS_SECRETS_DIR)\b[^}]*\}\s*=\s*(?:process\.)?env\b/;
const ENV_READ = (line: string): boolean => DOT_OR_BRACKET_READ.test(line) || DESTRUCTURE_READ.test(line);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, out);
      continue;
    }
    if (!name.endsWith(".ts") && !name.endsWith(".tsx")) continue;
    // Test code: the `*-test-support.ts` modules only run under `bun test` (knip keeps them out of production too).
    if (name.includes(".test.") || name.endsWith("-test-support.ts") || name.endsWith(".d.ts")) continue;
    out.push(full);
  }
  return out;
}

describe("STATE-DIR-DOOR-01 · una sola porta per la cartella di stateDir", () => {
  test("nessun file del server legge DATA_DIR o TOPICS_DATA_DIR da solo", () => {
    const offenders: string[] = [];
    for (const file of [...sourceFiles(join(ROOT, "server")), ...sourceFiles(join(ROOT, "shared"))]) {
      const rel = relative(ROOT, file);
      if (rel === THE_DOOR) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (ENV_READ(line)) offenders.push(`${rel}:${i + 1}`);
      });
    }
    expect(
      offenders,
      `queste letture aggirano ${THE_DOOR}: due nomi non allineati sono il difetto del 25/08`,
    ).toEqual([]);
  });

  test("il matcher prende le tre forme di lettura, non solo il punto", () => {
    // Trovato con la falsificazione richiesta dal task: il solo `env.DATA_DIR`
    // lasciava passare bracket access e destructuring senza dire nulla.
    expect(ENV_READ('const a = process.env["DATA_DIR"];')).toBe(true);
    expect(ENV_READ("const b = process.env['TOPICS_DATA_DIR'];")).toBe(true);
    expect(ENV_READ("const { DATA_DIR } = process.env;")).toBe(true);
    expect(ENV_READ("const { DATA_DIR: renamed } = env;")).toBe(true);
    expect(ENV_READ("const c = process.env?.TOPICS_DATA_DIR;")).toBe(true);
    // The secrets folder goes through the same door (relay identity, installation id).
    expect(ENV_READ("const s = process.env.TOPICS_SECRETS_DIR;")).toBe(true);
    expect(ENV_READ('const s = env["TOPICS_SECRETS_DIR"];')).toBe(true);
    expect(ENV_READ("const { TOPICS_SECRETS_DIR } = process.env;")).toBe(true);
    // E non prende un falso positivo sul nome vicino ma diverso.
    expect(ENV_READ("const d = process.env.APP_DATA_DIR;")).toBe(false);
    expect(ENV_READ("const dataDir = resolveDataDir(stateDir, env);")).toBe(false);
  });

  test("la porta dichiara la precedenza: TOPICS_DATA_DIR vince, DATA_DIR segue", () => {
    const stateDir = join(tmpdir(), `topics-door-${process.pid}-stateDir`);
    const both = { TOPICS_DATA_DIR: stateDir, DATA_DIR: join(stateDir, "data") } as NodeJS.ProcessEnv;
    expect(resolveStateDir(ROOT, both)).toBe(stateDir);
    expect(resolveDataDir(stateDir, both)).toBe(join(stateDir, "data"));
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("con il SOLO DATA_DIR lo stateDir NON torna nel repo: e' cio' che sostituisce la riga-ponte", () => {
    const isolatedDir = join(tmpdir(), `topics-door-${process.pid}-old-name`);
    const onlyOld = { DATA_DIR: isolatedDir } as NodeJS.ProcessEnv;
    expect(resolveStateDir(ROOT, onlyOld)).toBe(isolatedDir);
    expect(resolveDataDir(resolveStateDir(ROOT, onlyOld), onlyOld)).toBe(isolatedDir);
    rmSync(isolatedDir, { recursive: true, force: true });
  });

  test("senza nulla nell'ambiente: fuori dai test il repo, sotto test un rifiuto", () => {
    const empty = {} as NodeJS.ProcessEnv;
    // The production branch (fallback = repo) is covered by `assertNotLiveStateUnderTest`
    // with a non-test main; here we run under `bun test`, and the repo is the live state.
    expect(() => resolveStateDir(ROOT, empty)).toThrow(/live state dir/);
    expect(resolveDataDir(ROOT, empty)).toBe(join(ROOT, "data"));
    expect(envDataDir(empty)).toBeUndefined();
  });

  test("la cartella dei segreti: la variabile vince solo per il server vivo", () => {
    const live = "/srv/server.ts";
    expect(resolveSecretsDir("/state", {} as NodeJS.ProcessEnv, live)).toBe(join("/state", ".topics-secrets"));
    expect(resolveSecretsDir("/state", { TOPICS_SECRETS_DIR: "/keys" } as NodeJS.ProcessEnv, live)).toBe("/keys");
    // A child of the live server inherits the pin: with state of its own, or as a test run, it must not
    // follow it, or its keys land over the live ones.
    for (const own of [{ DATA_DIR: "/tmp/t" }, { TOPICS_DATA_DIR: "/tmp/t" }, { NODE_ENV: "test" }]) {
      expect(resolveSecretsDir("/state", { TOPICS_SECRETS_DIR: "/keys", ...own } as NodeJS.ProcessEnv, live)).toBe(join("/state", ".topics-secrets"));
    }
    expect(resolveSecretsDir("/state", { TOPICS_SECRETS_DIR: "/keys" } as NodeJS.ProcessEnv, "/repo/tests/unit/x.test.ts")).toBe(join("/state", ".topics-secrets"));
    // Moving the state root does not drag the keys along unless asked: they follow stateDir by default.
    expect(resolveSecretsDir("/other", { TOPICS_DATA_DIR: "/state" } as NodeJS.ProcessEnv, live)).toBe(join("/other", ".topics-secrets"));
  });

  test("l'identita' del socket: nessuna variabile in produzione, quindi base = cwd come prima", () => {
    expect(envDataDir({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(envDataDir({ DATA_DIR: "/tmp/a" } as NodeJS.ProcessEnv)).toBe("/tmp/a");
    expect(envDataDir({ TOPICS_DATA_DIR: "/tmp/b" } as NodeJS.ProcessEnv)).toBe("/tmp/b");
  });
});
