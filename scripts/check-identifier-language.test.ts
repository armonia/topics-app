/**
 * The gate that would have caught the four names, and the reason the obvious
 * repair would not have.
 *
 * `check:comment-language` recognises Italian by matching 85 stopwords, and six
 * of the eight tokens in `sostituisce`, `annunciaRipresa`, `NOTA_SESSIONE_MORTA`  allow-italian: the Italian names ARE the subject
 * and `PREFISSO_NOTA_ANTEPRIMA` are not on that list. So the first test here is  allow-italian: the Italian names ARE the subject
 * not decoration: it is the proof that asking "is this English?" answers a
 * question the other phrasing could not.
  * @covers GATE-03
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredNames, isKnown, serializeBaseline, words, PROJECT_WORDS } from "./check-identifier-language";
import { gitEnv } from "../tests/setup/bun-test-preload";

const DICT = "/usr/share/dict/words";
const dict = new Set<string>(
  existsSync(DICT) ? readFileSync(DICT, "utf8").split("\n").map((w) => w.trim().toLowerCase()).filter(Boolean) : [],
);
const hasDict = dict.size > 1000;

describe("spezzare un nome in parole", () => {
  test("camelCase, PascalCase, SCREAMING_SNAKE", () => {
    expect(words("annunciaRipresa")).toEqual(["annuncia", "ripresa"]);
    expect(words("NOTA_SESSIONE_MORTA")).toEqual(["nota", "sessione", "morta"]);
    expect(words("shouldAnnounceResume")).toEqual(["should", "announce", "resume"]);
  });

  test("le sigle corte non contano: `ctx`, `id`, `ms` non sono parole da giudicare", () => {
    expect(words("ctxId")).toEqual(["ctx"]);
  });
});

describe("le dichiarazioni, non ogni occorrenza", () => {
  test("prende const, function, interface, type", () => {
    const src = [
      "const replaces = 1;",
      "function shouldAnnounceResume() {}",
      "interface PreviewWorktree {}",
      "type Verdict = string;",
    ].join("\n");
    expect(declaredNames(src).map((d) => d.name)).toEqual([
      "replaces", "shouldAnnounceResume", "PreviewWorktree", "Verdict",
    ]);
  });

  test("una dichiarazione dentro un commento non e' una dichiarazione", () => {
    expect(declaredNames("// const sostituisce = 1;\n * const anteprima = 2;")).toEqual([]);
  });
});

describe.if(hasDict)("il giudizio", () => {
  test("i quattro nomi di quella sera sarebbero stati rossi", () => {
    for (const nome of ["sostituisce", "annunciaRipresa", "NOTA_SESSIONE_MORTA", "PREFISSO_NOTA_ANTEPRIMA"]) {
      const unknownWords = words(nome).filter((w) => !isKnown(w, dict));
      expect(`${nome}→${unknownWords.length > 0}`).toBe(`${nome}→true`);
    }
  });

  test("i nomi con cui li ho sostituiti sono verdi", () => {
    for (const nome of ["replaces", "shouldAnnounceResume", "DEAD_SESSION_NOTE", "PREVIEW_NOTE_PREFIX", "chipKey"]) {
      const unknownWords = words(nome).filter((w) => !isKnown(w, dict));
      expect(`${nome}→${unknownWords.join(",")}`).toBe(`${nome}→`);
    }
  });

  test("plurali e terze persone dell'inglese passano senza doverli elencare", () => {
    for (const w of ["replaces", "removed", "pending", "writer"]) expect(isKnown(w, dict)).toBe(true);
  });

  test("il vocabolario di progetto copre le parole che nessun dizionario ha", () => {
    for (const w of ["worktree", "dedupe", "topics", "tauri"]) {
      expect(`${w}→${isKnown(w, dict)}`).toBe(`${w}→true`);
      expect(PROJECT_WORDS.has(w)).toBe(true);
    }
  });
});

/**
 * The measure that opened this: CI run 33044796455, green, one line of log -
 * «no English dictionary on this system (/usr/share/dict/words): cannot judge
 * names, skipping» - and exit 0. `ubuntu-latest` carries no word list, so the
 * gate had never read a single name there while it went red on a Mac. This test
 * is the one that would have said so: it takes away the dictionary and demands
 * a non-zero exit.
 */
describe("senza dizionario il cancello non passa liscio", () => {
  const SCRIPT = join(import.meta.dir, "check-identifier-language.ts");

  test("dizionario assente: esce diverso da zero e dice cosa installare", () => {
    const run = spawnSync("bun", ["run", SCRIPT], {
      encoding: "utf8",
      env: { ...process.env, IDENTIFIER_LANGUAGE_DICT: join(import.meta.dir, "no-such-word-list-here") },
    });
    expect(run.status).not.toBe(0);
    const output = `${run.stdout}${run.stderr}`;
    expect(output).toContain("no English word list on this machine");
    expect(output).toContain("wamerican");
    // The word that made the old behaviour readable as coverage.
    expect(output).not.toContain("skipping");
  });
});

/**
 * And the other half of the same failure: the gate can only judge in CI if a
 * word list is on the runner. The list travels with the repo
 * (`scripts/english-words.txt`), so no install step is needed; what must not
 * happen is the gate leaving the chain CI runs (`gates:fast`, which the CI step
 * calls) or the list file being deleted, which would send the gate back to
 * being a green step that reads nothing.
 */
describe("CI runs the gate with a dictionary that travels with the repo", () => {
  const root = join(import.meta.dir, "..");
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };

  test("check:identifier-language is in gates:fast, and CI runs gates:fast", () => {
    expect(pkg.scripts["gates:fast"]).toContain("bun run check:identifier-language");
    expect(ci).toContain("bun run gates:fast");
  });

  test("the word list is in the repo", () => {
    expect(existsSync(join(root, "scripts", "english-words.txt"))).toBe(true);
  });
});

describe("the baseline merges when two branches change the names of different files it lists", () => {
  /** `git merge-file` exit code = number of conflicts. */
  function conflicts(base: string, ours: string, theirs: string): number {
    const dir = mkdtempSync(join(tmpdir(), "idl-merge-"));
    try {
      writeFileSync(join(dir, "base"), base);
      writeFileSync(join(dir, "ours"), ours);
      writeFileSync(join(dir, "theirs"), theirs);
      return spawnSync("git", ["merge-file", "-p", join(dir, "ours"), join(dir, "base"), join(dir, "theirs")], { env: gitEnv() }).status ?? -1;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const BASE = new Map([["src/a.ts", ["alfa"]], ["src/b.ts", ["beta"]]]);
  const OURS = new Map([["src/a.ts", ["alfa", "alfaDue"]], ["src/b.ts", ["beta"]]]);
  const THEIRS = new Map([["src/a.ts", ["alfa"]], ["src/b.ts", ["beta", "betaDue"]]]);
  /** The writer before 01/10/2026: the same JSON plus the date of the run. */
  const dated = (m: Map<string, string[]>, generated: string) =>
    `${JSON.stringify({ $schema: "identifier-language-baseline-v1", generated, files: Object.fromEntries(m) }, null, 2)}\n`;

  test("with the date, two updates on different days conflict", () => {
    expect(conflicts(dated(BASE, "2026-09-01"), dated(OURS, "2026-09-02"), dated(THEIRS, "2026-09-03"))).toBeGreaterThan(0);
  });

  test("without it, the same two updates merge cleanly", () => {
    expect(conflicts(serializeBaseline(BASE), serializeBaseline(OURS), serializeBaseline(THEIRS))).toBe(0);
  });

  test("limit: two branches that each add a NEW file in the same gap still conflict", () => {
    // Both insert at the same line; a line merge cannot order them. Replaying the
    // 5 merges of the 30 days before 01/10/2026 that conflicted on this file: 3
    // merge cleanly without the date, the other 2 changed the same file.
    const ours = new Map([...BASE, ["src/aa.ts", ["alfaBis"]]]);
    const theirs = new Map([...BASE, ["src/ab.ts", ["alfaTer"]]]);
    expect(conflicts(serializeBaseline(BASE), serializeBaseline(ours), serializeBaseline(theirs))).toBeGreaterThan(0);
  });
});
