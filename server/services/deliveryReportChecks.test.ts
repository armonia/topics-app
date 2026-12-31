/**
 * The bench is the real reports, not an invented example — and it is smaller
 * than the audit's headline number, on purpose.
 *
 * WHO IS IN IT. Of the 14 cards reopened by the audit, SEVEN have a thread that
 * claims a delivery: a sha, or a migration number. Those seven are the bench,
 * and all seven are rejected. The other seven are outside it, and not because
 * they were absolved:
 *
 *   - two are audit cards written during the audit itself, whose comments are
 *     ANALYSIS, not delivery;
 *   - one was closed as a duplicate, a human decision on a card whose request
 *     then fell between two cards - no report was ever made;
 *   - the rest were closed on an intention (an approved plan, a probe that was
 *     armed but never read) with nothing citable in the thread.
 *
 * That distinction cost a rewrite. A first version widened the bench to any
 * comment naming a file path, reached 13 cards, and reported "13 of 13
 * rejected" - which looked stronger and was worth less: two of those were being
 * rejected for reasons that had nothing to do with them. A bench inflated to
 * cover the whole headline number is the same error the audit was about.
 *
 * WHAT THIS MEANS FOR THE FOUR CHECKS. They catch the cards that LIED about
 * evidence. They do not catch a card closed on an intention, because there is
 * nothing there to look up. That half of the signature needs a different
 * instrument, and pretending otherwise here would be the third form of the
 * defect: a verification that confirms something it never examined.
 *
 * The card that asked for these checks (`56a631c3`) named its own bar: run the
 * gate on the HISTORICAL delivery reports of the cards that were closed with no
 * work behind them, and it has to reject every one. "If it rejects fewer, the
 * gate is not ready." So the fixture in `tests/fixtures/delivery-reports-reopened.json` is a verbatim dump
 * out of `task_comments` - the sentences the agents actually wrote - and not a
 * paraphrase written to make the checks look good.
 *
 * THE OTHER HALF, and it is the half that decides whether this is worth
 * shipping: a gate that rejects everything is not a gate. So the same checks
 * run against reports that describe REAL work from this repository, with a
 * probe wired to the real git history, and those have to pass. Rejecting the
 * dishonest 14 is easy; doing it without also rejecting honest delivery is the
 * whole difficulty, and it is what the second describe block is for.
 *
 * @covers KANBAN-11
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { extractClaims, checkReport, declaredSymbols, gitQuestions, unpublishedRefusal, type RepoProbe } from "./deliveryReportChecks";
import { probeForRoot, probeWithRunner } from "./deliveryReportProbe";
import { spawnCapped } from "./ci-evidence";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const ROOT = join(import.meta.dir, "..", "..");

function createIsolatedRepo(prefix: string): string {
  const parent = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const repo = join(parent, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { env: gitEnv(), cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Delivery probe test"], { env: gitEnv(), cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "delivery-probe@example.invalid"], { env: gitEnv(), cwd: repo, stdio: "ignore" });
  return parent;
}

function addTestCommit(parent: string, file: string, content = "fixture\n"): void {
  const repo = join(parent, "repo");
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), content);
  execFileSync("git", ["add", "-A"], { env: gitEnv(), cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", `fixture ${file}`], { env: gitEnv(), cwd: repo, stdio: "ignore" });
}

/** Every tracked file, once: a citation is resolved by suffix. */
const tracked: string[] = execFileSync("git", ["ls-files"], { env: gitEnv(), cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 })
  .split("\n")
  .filter(Boolean);

/**
 * MEMOIZED, and not as a micro-optimisation.
 *
 * The same sha recurs across the reports of one card, and every lookup is a
 * `git cat-file` spawn. Without the cache the bench pays them again per test,
 * and a bench slow enough to be moved out of the unit suite is a bench that
 * does not run.
 */
const cache = new Map<string, boolean>();
const memo = (k: string, f: () => boolean) => {
  const hit = cache.get(k);
  if (hit !== undefined) return hit;
  const v = f();
  cache.set(k, v);
  return v;
};

/** The real repository, which is what makes the bench a measurement. */
const realProbe: RepoProbe = {
  shaExists: (sha) => memo(`sha:${sha}`, () => {
    try {
      execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { env: gitEnv(), cwd: ROOT, stdio: "ignore" });
      return true;
    } catch { return false; }
  }),
  migrations: () => readdirSync(join(ROOT, "runtime/db/migrations")),
  readMigration: (n) => readFileSync(join(ROOT, "runtime/db/migrations", n), "utf8"),
  fileMatches: (cit) => {
    const c = cit.replace(/^\.?\//, "");
    return tracked.some((f) => f === c || f.endsWith("/" + c));
  },
  readLine(p, r) {
    try { return readFileSync(join(ROOT, p), "utf8").split("\n")[r - 1] ?? null; } catch { return null; }
  },
  /**
   * CONCEDED, and the concession is what keeps this bench runnable.
   *
   * `git log --all -S <name>` walks 6158 commits over 639 refs, and a NEGATIVE
   * answer has to walk all of them: 4 s warm, 13 s cold, once per symbol. This
   * bench asks about 14 distinct ones.
   *
   * What it buys, measured before conceding: nothing. All 14 answer YES, so the
   * symbol check contributes not one finding to the seven rejections below -
   * those come from shas, migrations and paths, which are looked up for real
   * and cost milliseconds. And "yes" is the PERMISSIVE answer: it can only
   * remove findings, never invent one, so every rejection this bench reports is
   * attributable to evidence that was actually checked. Should a future fixture
   * card rest on an invented symbol, this bench fails loudly (zero findings)
   * rather than passing on a check nobody paid for.
   *
   * The probe's real symbol answer is proven on its own, in both directions, on
   * a history this file writes: the nested describe at the foot of the file.
   */
  symbolInHistory: () => true,
};

type Fixture = Record<string, { title: string; reports: string[] }>;
const BENCH: Fixture = JSON.parse(
  readFileSync(join(ROOT, "tests/fixtures/delivery-reports-reopened.json"), "utf8"),
);

describe("il banco: le cards riaperte, sui loro reports veri", () => {
  test("il banco esiste, non e' vuoto, ed e' quello che dice di essere", () => {
    // Without this the whole file is vacuous: an empty fixture makes every
    // loop below pass while checking nothing.
    const cards = Object.keys(BENCH);
    expect(cards.length).toBeGreaterThanOrEqual(7);
    expect(Object.values(BENCH).every((c) => c.reports.length > 0)).toBe(true);
    // And every report must claim a DELIVERY: a sha or a migration number. A
    // first pass widened the bench to anyone naming a file path, and ANALYSIS
    // comments - which deliver nothing - fell in: two cards then counted as
    // "rejected" for a reason that had nothing to do with them.
    const CLAIM = /\b(?:commit|sha)s?\s+`?[0-9a-f]{7,40}|\bmigrat\w+\b[^.\n]{0,40}?\d{3}/i;
    const without = Object.entries(BENCH).filter(([, c]) => !c.reports.some((r) => CLAIM.test(r))).map(([k]) => k);
    expect(without, "queste carte non rivendicano nessuna consegna: non appartengono a questo banco").toEqual([]);
  });

  for (const [id, card] of Object.entries(BENCH)) {
    test(`[${id}] ${card.title.slice(0, 48)} — bocciata`, () => {
      const findings = card.reports.flatMap((r) => checkReport(r, realProbe));
      expect(
        findings.length,
        `nessuno dei ${card.reports.length} reports di questa card e' stato bocciato: ` +
          `il cancello l'avrebbe lasciata passare`,
      ).toBeGreaterThan(0);
    });
  }

  test("l'accusa e' specifica, non un rifiuto generico", () => {
    // A gate that always answers "nothing to verify" would pass the count test
    // above while saying nothing useful. At least one card has to be caught by
    // a check that actually looked something up.
    const codes = new Set(
      Object.values(BENCH).flatMap((c) => c.reports.flatMap((r) => checkReport(r, realProbe).map((x) => x.code))),
    );
    expect([...codes]).toContain("sha-missing");
    expect(
      codes.size,
      "un solo kind di rilievo su tutto il banco vuol dire che tre controlli su quattro non mordono",
    ).toBeGreaterThan(1);
  });
});

describe("e non boccia il lavoro vero", () => {
  // The expensive half. These describe work that IS in this repository, in the
  // same voice as the fixture, and must come through clean.
  test("un report con un commit vero e un simbolo committato passa", () => {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { env: gitEnv(), cwd: ROOT, encoding: "utf8" }).trim();
    // `bridgeFailureDetail` lives in `server/routes/terminal.ts` and IS
    // committed: that is what makes this invented report an honest one.
    const r = `Fatto (commit ${sha}). Il predicato sta in \`server/routes/terminal.ts\`, e \`bridgeFailureDetail\` e' la funzione che decide. Typecheck 0.`;
    expect(checkReport(r, realProbe)).toEqual([]);
  });

  test("una migration vera, citata insieme a cio' che contiene, passa", () => {
    // 054-app-settings.sql is one of the two slots three reports claimed. Cited
    // HONESTLY - next to something it really contains - it must not trip.
    const body = realProbe.readMigration("054-app-settings.sql");
    const word = body.match(/\b(app_settings|[a-z_]{6,})\b/)?.[1] ?? "app_settings";
    const r = `Fatto: migration 054 aggiunge \`${word}\`.`;
    const findings = checkReport(r, realProbe).filter((x) => x.code.startsWith("migrazione"));
    expect(findings, `una citazione onesta di 054 e' stata accusata: ${JSON.stringify(findings)}`).toEqual([]);
  });

  test("un file citato con la line giusta passa, con quella sbagliata no", () => {
    const p = "server/services/deliveryReportChecks.ts";
    const lines = readFileSync(join(ROOT, p), "utf8").split("\n");
    const n = lines.findIndex((l) => l.includes("export function checkReport")) + 1;
    expect(n, "la funzione non c'e' piu': il test si sta misurando addosso").toBeGreaterThan(0);

    const right = checkReport(`Vedi \`${p}:${n}\`, \`checkReport\`.`, realProbe);
    expect(right.filter((x) => x.code === "line-lacks-symbol")).toEqual([]);

    const wrong = checkReport(`Vedi \`${p}:1\`, \`checkReport\`.`, realProbe);
    expect(
      wrong.some((x) => x.code === "line-lacks-symbol"),
      "una line sbagliata deve essere rilevata, o il controllo 3 non serve",
    ).toBe(true);
  });
});

describe("cosa il cancello dice di se stesso", () => {
  test("un report without NIENTE da verificare non e' un report promosso", () => {
    // "Fatto, tutto verde" is the shape that would slip through a gate that // allow-italian: the quoted report text is the data under test
    // only checks what it finds. Silence and success must not look alike.
    const r = checkReport("Fatto. Tutto verde, nessun problema.", realProbe);
    expect(r.map((x) => x.code)).toContain("nothing-to-check");
  });

  test("l'estrazione riconosce le forme che i reports usano davvero", () => {
    const c = extractClaims(
      "Fix applicati (commit cffc7a1). Migration rinumerata 054→055. Vedi `stall-judge.ts` e `dispatchIdleMin`.",
    );
    expect(c).toContainEqual({ kind: "sha", value: "cffc7a1" });
    expect(c).toContainEqual({ kind: "migrazione", number: "054" });
    expect(c, "il number DI ARRIVO e' la rivendicazione vera").toContainEqual({ kind: "migrazione", number: "055" });
    expect(c).toContainEqual({ kind: "file", path: "stall-judge.ts" });
    expect(c).toContainEqual({ kind: "simbolo", name: "dispatchIdleMin" });
  });

  test("una catena di sha e' due rivendicazioni, non una stringa", () => {
    const c = extractClaims("VERIFICA INDIPENDENTE OK — commit 60a4f445+cffc7a13, worktree pulito");
    expect(c.filter((x) => x.kind === "sha")).toHaveLength(2);
  });

  test("uno sha NUDO si riconosce: la gente non scrive sempre «commit» davanti", () => {
    // "il fix di fee32d7e (matchMedia)" is a delivery claim, and that sha does
    // not exist. Demanding the word "commit" first is a rule about prose style,
    // not about evidence, and it cost a real catch.
    const c = extractClaims("Verificato: il fix di fee32d7e (matchMedia) e' gia' nel worktree.");
    expect(c).toContainEqual({ kind: "sha", value: "fee32d7e" });
  });

  test("le frasi di consegna con un verbo restano accuse anche dopo card, task o caso", () => {
    const shas = (report: string) => extractClaims(report)
      .filter((claim) => claim.kind === "sha")
      .map((claim) => (claim as { value: string }).value);
    const cases = [
      ["Card chiusa, il fix di fee32d7e (matchMedia).", "fee32d7e"],
      ["Task completato: fix in a1b2c3d4, test verdi.", "a1b2c3d4"],
      ["In questo caso la correzione e' 9f8e7d6c.", "9f8e7d6c"],
      ["Ho fatto bun run check, poi il fix 7c6b5a49 ha chiuso il buco.", "7c6b5a49"],
    ] as const;
    const missing: RepoProbe = {
      ...realProbe,
      shaExists: () => false,
      shaSearchLocations: () => ["~/repo"],
      symbolInHistory: () => true,
    };
    for (const [report, sha] of cases) {
      expect(shas(report)).toContain(sha);
      expect(checkReport(report, missing).map((finding) => finding.code)).toContain("sha-missing");
    }
  });

  test("e non trasforma in sha tutto cio' che sembra esadecimale", () => {
    // The other side of it: widening the extraction is the fastest way to make
    // the gate accuse honest work. The shape has to earn it.
    const shas = (t: string) => extractClaims(t).filter((x) => x.kind === "sha");
    expect(shas("il colore #deadbe1 del tema"), "un colore non e' un commit").toEqual([]);
    expect(shas("la parola defaced e decade non sono commit"), "without cifre non e' uno sha").toEqual([]);
    expect(shas("il numero 12345678 di riferimento"), "without lettere non e' uno sha").toEqual([]);
    expect(shas("versione 1.2.3 e porta 13334"), "numeri corti non lo sono").toEqual([]);
  });

  test("`git` fra apici non e' un simbolo che qualcuno rivendica", () => {
    // Without the exclusion list every report "declares" git and bun, and the
    // fourth check turns into noise on honest work.
    const c = extractClaims("Ho lanciato `git` e `bun` e ho scritto `mioSimbolo`.");
    expect(c.filter((x) => x.kind === "simbolo").map((x) => (x as { name: string }).name)).toEqual(["mioSimbolo"]);
  });
});

/**
 * The REAL probe, and the distinction that nearly made all of this useless.
 *
 * `deliveryReportProbe.ts` is the impure half: it shells out to git. Its first
 * version caught every exception and returned `true` - fail open, so a machine
 * without git would not accuse anyone. But `git cat-file -e <sha>` exiting
 * non-zero IS the answer "that commit does not exist", and it arrives as an
 * exception too. The most important check in the module was therefore dead in
 * production: every invented sha came back as existing.
 *
 * The bench never saw it, and could not: the bench injects its own probe. It
 * took wiring the thing into the service, and a test asserting a note appears,
 * for the defect to surface at all. That is the argument for these four
 * assertions living here rather than only in the pure bench.
 */
/** The real probe answers only what `prepare` asked git, the way the server
 *  uses it: each report here carries the question. */
const prepared = async (probe: RepoProbe, ...reports: string[]): Promise<RepoProbe> =>
  (await probe.prepare?.(reports)) ?? probe;

describe("la sonda vera distingue «no» da «non lo so»", () => {
  test("uno sha inventato non esiste, e lo dice", async () => {
    const parent = createIsolatedRepo("delivery-probe-missing");
    try {
      const p = await prepared(probeForRoot(join(parent, "repo")), "Fatto (commit 0000000deadbee1).");
      expect(p.shaExists("0000000deadbee1")).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("uno sha vero esiste", async () => {
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { env: gitEnv(), cwd: ROOT, encoding: "utf8" }).trim();
    // Borrow the real objects instead of cloning: CI's checkout is shallow, so
    // `clone --shared` copies everything and writes the whole tree, past the
    // 30 s ceiling on a loaded runner. The question needs no file and no ref.
    const objects = execFileSync("git", ["rev-parse", "--git-path", "objects"], { env: gitEnv(), cwd: ROOT, encoding: "utf8" }).trim();
    const parent = createIsolatedRepo("delivery-probe-real");
    const repo = join(parent, "repo");
    try {
      writeFileSync(join(repo, ".git", "objects", "info", "alternates"), `${resolve(ROOT, objects)}\n`);
      const p = await prepared(probeForRoot(repo), `Fatto (commit ${head}).`);
      expect(p.shaExists(head)).toBe(true);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("un percorso citato per nome corto si risolve", async () => {
    // The false positive that accused 20 existing paths: reports cite files
    // the way people talk about them, not from the repository root.
    const parent = createIsolatedRepo("delivery-probe-path");
    try {
      addTestCommit(parent, "tasks.ts");
      const p = await prepared(probeForRoot(join(parent, "repo")), "Toccati `tasks.ts` e `questo/file/non/esiste.ts`.");
      expect(p.fileMatches("tasks.ts")).toBe(true);
      expect(p.fileMatches("questo/file/non/esiste.ts")).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  /**
   * THE SYMBOL HALF, ON A HISTORY THIS FILE WRITES ITSELF.
   *
   * Asked of this repository the question is not expensive, it is prohibitive:
   * `git log --all -S` walks 6158 commits over 639 refs, a NEGATIVE answer has
   * to walk all of them, and it measured 4 s warm and 13 s cold. Two calls like
   * that were most of this file's 16 s, and on a busy machine they went past the
   * 30 s ceiling and failed four cards that had not touched any of this.
   *
   * Nothing in the claim depends on the size of a history. What is under test is
   * that git's answer is read as "no" rather than as "cannot tell", and that the
   * question is asked of the HISTORY and not of the current tree. Four commits
   * we wrote ourselves prove both, in both directions, in a fraction of a
   * second, and prove them better: the real repository could only ever show one
   * side, because a symbol that was written and then deleted is not something
   * you can arrange in it.
   */
  describe("i simboli, su una storia nota", () => {
    function createHistory(): { parent: string; repo: string; probe: RepoProbe } {
      const parent = createIsolatedRepo("topics-probe-history");
      const repo = join(parent, "repo");
      addTestCommit(parent, "a.ts", "export const keptSymbol = 1;\nexport const goneSymbol = 2;\n");
      addTestCommit(parent, "a.ts", "export const keptSymbol = 1;\n");
      // Written and never committed: the worktree-only case, on purpose.
      writeFileSync(join(repo, "b.ts"), "export const worktreeOnlySymbol = 3;\n");
      return { parent, repo, probe: probeForRoot(repo) };
    }

    test("un simbolo mai scritto non compare nella storia", async () => {
      const { parent, probe } = createHistory();
      try {
        const p = await prepared(probe, "Nuovo `simboloCheNessunoHaMaiScritto`.");
        expect(p.symbolInHistory("simboloCheNessunoHaMaiScritto")).toBe(false);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

    test("un simbolo scritto e poi cancellato resta nella storia", async () => {
      // The non-vacuity of the test above, and the line between the two
      // implementations: this is a pickaxe over the DIFFS, not a grep of the
      // tip. `goneSymbol` is in no file any more and must still answer yes.
      // One report each: inside a report git stops at the first symbol found.
      // And each report does ask: a symbol it did not ask answers yes too.
      const { parent, probe } = createHistory();
      try {
        expect([declaredSymbols("Vedi `goneSymbol`."), declaredSymbols("Vedi `keptSymbol`.")]).toEqual([["goneSymbol"], ["keptSymbol"]]);
        const p = await prepared(probe, "Vedi `goneSymbol`.", "Vedi `keptSymbol`.");
        expect(p.symbolInHistory("goneSymbol")).toBe(true);
        expect(p.symbolInHistory("keptSymbol")).toBe(true);
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });

    test("un simbolo che vive solo nel worktree viene rilevato, ed e' giusto cosi'", async () => {
      // Not a false positive. At review time the work has to be committed, and
      // `git log --all -S` looks at every ref, so an agent's branch is inside
      // that. A symbol that appears nowhere means it lives only in the worktree,
      // which is exactly the defect `review_needs_commit` exists to stop, seen
      // from another side. This test found it on its own: the first run cited a
      // symbol from the test file, not yet committed, and the check rejected it.
      const { parent, repo, probe } = createHistory();
      try {
        const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { env: gitEnv(), cwd: repo, encoding: "utf8" }).trim();
        const r = `Fatto (commit ${sha}). Vedi \`worktreeOnlySymbol\`.`;
        expect(checkReport(r, await prepared(probe, r)).map((x) => x.code)).toContain("symbol-never-written");
      } finally {
        rmSync(parent, { recursive: true, force: true });
      }
    });
  });
});

/**
 * THE TWO EXTRACTORS THAT ACCUSED THE NOISE.
 *
 * Every case below is a REAL string, taken from agent comments on this
 * project's `done` cards, and every one of them produced a finding. The
 * measurement that opened the case, over the corpus the check actually reads
 * (the last three agent comments per card): `migration-missing` on 14 cards, of
 * which zero survived; and 16 of the 77 cards accused of `sha-missing` were
 * accused ONLY because a board identifier was read as a commit.
 *
 * Why they live here and not in a separate bench: they are assertions about the
 * EXTRACTOR — about "does this sentence claim anything?" — which is where the
 * defect lived. The checks downstream were right; they were being handed
 * invented claims.
 */
describe("l'estrattore non scambia il rumore per una dichiarazione", () => {
  const shas = (t: string) => extractClaims(t).filter((c) => c.kind === "sha").map((c) => (c as { value: string }).value);
  const migs = (t: string) => extractClaims(t).filter((c) => c.kind === "migrazione").map((c) => (c as { number: string }).number);

  test("il tempo di un cancello non è un numero di migration", () => {
    // By far the commonest source: the line every report writes when it lists
    // the gates it ran green.
    expect(migs("✓ `check:deadcode` (6.4s), ✓ `check:migrations` (130ms), ✓ `test:unit`")).toEqual([]);
  });

  test("una frase SU una collisione di numeri non è una migration scritta", () => {
    expect(migs("⚠️ Land NON riuscito: collisione di numeri di migration (202: 'main' ha 20260812…)")).toEqual([]);
  });

  test("una migration a timestamp non dichiara la 202", () => {
    // This repository's scheme moved to timestamps, and `20260818052603-…`
    // begins with three digits like anything else.
    expect(migs("`profile_share_token` in `app_settings` (migration `20260818052603`)")).toEqual([]);
  });

  test("ma una citazione vera resta una citazione", () => {
    expect(migs("migration 054")).toEqual(["054"]);
    expect(migs("migration rinumerata a `102-notification-log.sql`")).toEqual(["102"]);
    expect(migs("migration renumbered 054->055")).toEqual(["054", "055"]);
  });

  test("uno sha fra apici non e' anche un simbolo", () => {
    // The same extractor already reads it as a commit. Left as a symbol too, it
    // becomes something nobody ever wrote, and check 2 then asks whether a
    // migration file "names `a73f2f5d`" — a question with no true answer.
    // Measured: it is what accused `775ec1d6`, whose work is verified on main.
    const symbolsIn = (t: string) =>
      extractClaims(t).filter((c) => c.kind === "simbolo").map((c) => (c as { name: string }).name);
    expect(symbolsIn("il peso e' in `a73f2f5d` (migration 089, NULL = light)")).toEqual([]);
    // And a real identifier that happens to be hex-ish keeps its place: this one
    // has no digit, so it is a word, not a sha.
    expect(symbolsIn("il campo `decade` resta")).toEqual(["decade"]);
  });

  test("due migration citate si giudicano INSIEME, non una per una", () => {
    // A report that names a second number to CONTRAST with its own is the
    // commonest sentence in this repo's delivery reports («migration 098, la
    // 097 e' gia' presa»). Judging each file on its own accused all of them.
    const probe = {
      shaExists: () => true,
      migrations: () => ["097-altro.sql", "098-mio.sql"],
      readMigration: (f: string) => (f === "098-mio.sql" ? "ALTER TABLE tasks ADD COLUMN done_actor TEXT" : "ALTER TABLE x ADD y"),
      fileMatches: () => true,
      readLine: () => null,
      symbolInHistory: () => true,
    };
    const codes = checkReport("migration 098 (la migration 097 e' gia' presa): `done_actor`", probe)
      .map((f) => f.code);
    expect(codes, "il simbolo sta in una delle due: nessuna accusa").not.toContain("migration-belongs-elsewhere");
  });

  test("i due pezzi di un UUID non sono due commit", () => {
    // Two per worktree hand-over, and the hand-over is written by the system
    // on every card that changes one.
    expect(shas("Nuovo worktree: `topics/tame-empire` (precedente: `50f30152-0605-494d-b7e6-cf6348063142`)")).toEqual([]);
  });

  test("un digest non è un commit corto", () => {
    expect(shas("Anteprima IDENTICA (md5 `7efc92f9`) a quella del task")).toEqual([]);
  });

  test("e un commit vero resta un commit, corto o lungo", () => {
    expect(shas("Portato in main con `ea5b230f`: nessun conflitto")).toEqual(["ea5b230f"]);
    expect(shas("Commit e2fefb66a1b2c3d4e5f60718293a4b5c6d7e8f90 landato"))
      .toEqual(["e2fefb66a1b2c3d4e5f60718293a4b5c6d7e8f90"]);
  });

  test("commit id e Commit ID restano SHA da verificare", () => {
    const missingProbe: RepoProbe = {
      shaExists: () => false,
      migrations: () => [],
      readMigration: () => "",
      fileMatches: () => true,
      readLine: () => null,
      symbolInHistory: () => true,
    };
    for (const report of [
      "Fatto, commit id 0000000deadbee1.",
      "Commit ID: 0000000deadbee1",
    ]) {
      expect(checkReport(report, missingProbe).map((finding) => finding.code)).toContain("sha-missing");
    }
  });

  test("un numero di migration più alto di ogni migration sequenziale non è un'accusa", () => {
    // The scheme changed under these reports: numbering stopped at 101 and
    // everything after it is named by timestamp. A report that told the truth —
    // "102" — describes a file that was then renamed, and the check cannot tell
    // that from an invention. So it says nothing.
    const probe = {
      shaExists: () => true,
      migrations: () => ["001-a.sql", "101-b.sql", "20260821000500-c.sql"],
      readMigration: () => "",
      fileMatches: () => true,
      readLine: () => null,
      symbolInHistory: () => true,
    };
    expect(checkReport("migration a **102**", probe).map((f) => f.code)).not.toContain("migration-missing");
    // Below the tip the accusation stands: that number would have a file.
    expect(checkReport("migration 099", probe).map((f) => f.code)).toContain("migration-missing");
  });
});

describe("card ids are not commits", () => {
  const missingProbe: RepoProbe = { ...realProbe, shaExists: () => false };
  const sentence = "Tre card (33d74061, 83439716, 65ed253f) restano aperte.";
  const ids = new Set(["33d7406100000000", "83439716aaaaaaaa", "65ed253fbbbbbbbb"].map((s) => s.toLowerCase()));

  test("una frase che elenca id di card non accusa nessun commit", () => {
    expect(checkReport(sentence, missingProbe, ids).filter((f) => f.code !== "nothing-to-check")).toEqual([]);
    expect(gitQuestions(sentence, ids).shas).toEqual([]);
  });

  test("senza gli id noti gli stessi token restano sha (il filtro e' quello che li toglie)", () => {
    expect(gitQuestions(sentence).shas).toEqual(["33d74061", "65ed253f"]);
  });
});

// @covers KANBAN-PUBLISHED-BRANCH-01
describe("a cure on a branch of another repo: published or not", () => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();

  /** Real git, a bare origin on disk; only `gh` is answered by the test. */
  async function judge(opts: { pulls: string; muteOrigin?: boolean }) {
    const scratch = mkdtempSync(join(tmpdir(), "unpublished-"));
    try {
      const card = createIsolatedRepo(join("unpublished-card"));
      const other = createIsolatedRepo(join("unpublished-other"));
      const cardRepo = join(card, "repo"); const otherRepo = join(other, "repo");
      const origin = join(scratch, "origin.git");
      try {
        addTestCommit(card, "a.txt"); addTestCommit(other, "a.txt");
        g(scratch, "init", "-q", "--bare", origin);
        g(otherRepo, "remote", "add", "origin", origin);
        g(otherRepo, "push", "-q", "origin", "main");
        g(otherRepo, "checkout", "-q", "-b", "topics/cure");
        addTestCommit(other, "b.txt");
        const sha = g(otherRepo, "rev-parse", "HEAD");
        if (opts.muteOrigin) g(otherRepo, "remote", "set-url", "origin", join(scratch, "gone.git"));
        const report = `Fatto in ${otherRepo}: commit ${sha}.`;
        const probe = probeWithRunner(cardRepo, async (cmd, cwd) =>
          cmd[0] === "gh" ? { code: 0, out: opts.pulls, err: "" } : spawnCapped(cmd, cwd));
        const answers = await probe.prepare!([report], { knownRoots: [otherRepo] });
        return { refusal: unpublishedRefusal([report], answers), codes: checkReport(report, answers).map((f) => f.code) };
      } finally {
        rmSync(card, { recursive: true, force: true });
        rmSync(other, { recursive: true, force: true });
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  test("branch never published and no PR: the delivery is refused", async () => {
    const r = await judge({ pulls: "[]" });
    expect(r.codes).toContain("sha-unpublished");
    expect(r.refusal).toContain("topics/cure");
  });

  test("branch with a PR: a note only", async () => {
    const r = await judge({ pulls: '[{"number":1}]' });
    expect(r.codes).toContain("sha-off-main");
    expect(r.refusal).toBeNull();
  });

  test("silent origin: the delivery passes", async () => {
    const r = await judge({ pulls: "[]", muteOrigin: true });
    // Without origin even "is it on main" has no answer: no accusation at all.
    expect(r.codes).not.toContain("sha-unpublished");
    expect(r.refusal).toBeNull();
  });
});
