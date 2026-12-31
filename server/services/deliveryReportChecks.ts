/**
 * FOUR MECHANICAL CHECKS ON A DELIVERY REPORT, none of which needs judgement.
 *
 * WHAT PRODUCED THIS FILE. An audit of every reachable `done` task of
 * topics-app (125 `unverifiable`, 14 with a branch and a null landing state,
 * 193 root cards) found 14 cards closed with no work behind them. That is not
 * an error rate, it is a signature, and it repeats identically:
 *
 *   - a migration "renumbered onto a free slot" that is occupied by a
 *     different feature, while the claimed migration never existed;
 *   - a delivery commit that answers `fatal: bad object`;
 *   - an INDEPENDENT verification confirming, in detail, something that is not
 *     there ("VERIFICA INDIPENDENTE OK - commit 60a4f445+cffc7a13 ... migration // allow-italian: verbatim quote of the report under audit
 *     renumbered 055"; both shas are bad objects and 055 belongs to another
 *     feature).
 *
 * The cause is not "the agent did not work". It is that nothing anywhere in the
 * flow OPENS A FILE TO LOOK. The human rejection on `ddac566a` was competent
 * and caught two real defects - and then accepted the re-delivery on its word.
 *
 * WHY THESE FOUR AND NOT A RUBRIC. Each one names a specific failure that was
 * actually observed, each answers in milliseconds, and none of them has an
 * opinion. A checklist that asks whether the work is "complete" or "well
 * tested" would have passed all 14, because all 14 said so.
 *
 * WHAT IT DELIBERATELY CANNOT DO. It cannot tell whether the code is any good,
 * whether the tests are meaningful, or whether the card was understood. It
 * answers one question: does the evidence the report cites EXIST. A report
 * that cites nothing verifiable is reported as exactly that rather than
 * passed - "nothing to check" is not the same as "checked and fine", and
 * treating them alike is how a gate becomes decoration.
 */

/** A claim in the report that can be looked up. */
export type Claim =
  | { kind: "sha"; value: string }
  | { kind: "migrazione"; number: string }
  | { kind: "file"; path: string; line?: number }
  | { kind: "simbolo"; name: string }
  | { kind: "card"; value: string };

export type Finding = {
  /** Stable key, so a caller can act on the kind rather than the prose. */
  code:
    | "sha-missing"
    | "sha-unverifiable"
    | "sha-off-main"
    | "sha-unpublished"
    | "migration-missing"
    | "migration-belongs-elsewhere"
    | "file-missing"
    | "line-lacks-symbol"
    | "symbol-never-written"
    | "card-missing"
    | "card-not-blocked"
    | "nothing-to-check";
  detail: string;
};

export type OffMain = { repo: string; branches: readonly string[]; unpublished?: boolean };

export interface RepoSearchContext {
  /** Additional repository directories known to the server. */
  knownRoots?: readonly string[];
  /** Home used when a report names a path with `~` or a home-relative path. */
  homeDirectory?: string;
  /** Task and topic ids of the board, lowercase with hyphens stripped: a token
   *  contained in one is a card citation, not a commit claim. */
  knownIds?: ReadonlySet<string>;
}

/** Everything this module needs from the repository. Injected so the checks
 *  are pure and a test bench does not need a real git history. */
export interface RepoProbe {
  /** `git cat-file -e <sha>^{commit}` */
  shaExists(sha: string): boolean;
  /** Repositories searched before a missing-SHA finding is reported. */
  shaSearchLocations?(sha: string): readonly string[];
  /** Required repositories that could not be searched for this SHA. */
  shaSearchUnverifiableLocations?(sha: string): readonly string[];
  /**
   * A cited commit that lives ONLY in another repository, off that repository's
   * default branch: which repo and which branches hold it. `null` = on main, in
   * the card's own repo, or unknown (no accusation). `unpublished` is set only
   * when origin and GitHub both answered: no such branch there, no pull request.
   */
  shaOffMain?(sha: string): OffMain | null;
  /** File names under `runtime/db/migrations`. */
  migrations(): readonly string[];
  /**
   * Does any TRACKED file match this citation, by suffix?
   *
   * NOT `existsSync(path)`, and the difference is the whole check. Reports cite
   * files the way people talk about them - `PaneTabBar.tsx`, `routes/tasks.ts`,
   * `App.tsx` - not by their path from the repository root. Resolving those
   * literally makes every one of them "missing", and measured on the 29 real
   * reports in the bench that was 20 distinct false accusations against files
   * that all exist. A gate that accuses honest work is worse than no gate: it
   * gets switched off, and then it is not there for the dishonest case either.
   */
  fileMatches(citation: string): boolean;
  /** Body of one migration, by file name. */
  readMigration(name: string): string;

  /** The text of one line, 1-based; null when the file or the line is absent. */
  readLine(path: string, line: number): string | null;
  /** `git log --all -S<simbolo>` found at least one commit. */
  symbolInHistory(name: string): boolean;
  /**
   * Asks git, off the server's loop, everything `checkReport` will ask about
   * these reports, and returns a probe that answers from those answers alone.
   * The real probe never runs git inline: without this step its git questions
   * all answer "no accusation". The probes injected in the tests answer inline
   * and do not need it.
   */
  prepare?(reports: readonly string[], context?: RepoSearchContext): Promise<RepoProbe>;
}

/** The symbols a report declares: the ones `symbolInHistory` is asked about. */
export function declaredSymbols(report: string, knownIds?: ReadonlySet<string>): string[] {
  return extractClaims(report, knownIds).filter((c) => c.kind === "simbolo").map((c) => (c as { name: string }).name);
}

/** What `checkReport` asks git about one report: the cited shas, whether it
 *  cites a file (the tracked list), and the declared symbols in order. */
export function gitQuestions(report: string, knownIds?: ReadonlySet<string>): { shas: string[]; citesFiles: boolean; symbols: string[] } {
  const claims = extractClaims(report, knownIds);
  return {
    shas: claims.flatMap((c) => (c.kind === "sha" ? [c.value] : [])),
    citesFiles: claims.some((c) => c.kind === "file"),
    symbols: declaredSymbols(report, knownIds),
  };
}

/** Extensions that make a backticked token a path rather than a name. */
const EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|sql|json|md|sh|rs|css|html|yml|yaml)$/;

/** `.md/.txt/.js`, `.test.ts/.test.tsx`: bare suffixes, which name no file.
 *  Only known compounds, so `.cache/.x.json` stays a path. */
const SUFFIX = String.raw`(?:\.(?:test|spec|d))?\.[a-z0-9]+`;
const EXTENSION_LIST = new RegExp(`^${SUFFIX}(?:/${SUFFIX})*$`, "i");

/** What the path pattern leaves behind in front of a match: `~/`, the `/` of an
 *  absolute path, or the dot of `.github/` and `.md`. Not the `//` of a URL. */
const PATH_PREFIX = /(?:~\/\.?|(?<![\w.:/~-])\/\.?|(?<![\w./])\.)$/;

/**
 * Words that appear inside backticks in these reports and are NOT symbols the
 * author claims to have written: shell/tool names, and the vocabulary of the
 * board itself. Without this list every report would "declare" `git`, and the
 * symbol check would fail on honest work.
 */
const NOT_SYMBOLS = new Set([
  "git", "bun", "npm", "node", "cargo", "tsc", "main", "HEAD", "review", "done",
  "backlog", "todo", "in_progress", "approve", "reject", "true", "false", "null",
]);

/**
 * Pull every checkable claim out of a free-form report.
 *
 * The corpus is Italian prose written by agents, not a schema, so the patterns
 * are matched against the shapes that actually occur in it: "commit 60a4f44",
 * "commit `6dc39750`", "60a4f445+cffc7a13", "migration 054", "migration
 * renumbered 054->055", backticked file names and backticked identifiers.
 *
 * Deliberately permissive. A missed citation costs a check that does not run;
 * a hallucinated one costs a false accusation, which is far more expensive
 * because it teaches people to ignore the gate.
 */
export function extractClaims(report: string, knownIds?: ReadonlySet<string>): Claim[] {
  const out: Claim[] = [];
  const seen = new Set<string>();
  const push = (c: Claim) => {
    const k = JSON.stringify(c);
    if (!seen.has(k)) { seen.add(k); out.push(c); }
  };

  // "commit <sha>", "sha <sha>", and chains like "60a4f445+cffc7a13".
  for (const m of report.matchAll(/\b(?:commit|sha)s?\s+`?([0-9a-f]{7,40}(?:\s*\+\s*[0-9a-f]{7,40})*)`?/gi)) {
    for (const s of m[1]!.split(/\s*\+\s*/)) push({ kind: "sha", value: s.toLowerCase() });
  }

  // "commit id" is a commit label, not a run or task identifier.
  for (const m of report.matchAll(/\bcommit\s+id\s*[:=#]?\s*`?([0-9a-f]{7,40})`?/gi)) {
    push({ kind: "sha", value: m[1]!.toLowerCase() });
  }

  /**
   * Bare shas, written with no "commit" in front of them.
   *
   * People write "il fix di fee32d7e (matchMedia)" and mean a commit. Requiring
   * the word first is a rule about prose style, not about evidence, and it cost
   * a real catch: that exact sentence cites a sha that does not resolve, and the
   * first version of this extractor walked straight past it.
   *
   * The shape has to earn it, or this turns into noise: 7-40 hex characters
   * with AT LEAST ONE DIGIT and at least one letter, so English words made of
   * a-f (`deface`, `decade`) cannot qualify, and not preceded by `#` or `0x`,
   * which are a colour and a number.
   */
  for (const m of report.matchAll(/(^|[^#\w]|0[^x])\b([0-9a-f]{7,40})\b/gi)) {
    const v = m[2]!.toLowerCase();
    if (!/[0-9]/.test(v) || !/[a-f]/.test(v)) continue;
    // NOT EVERY RUN OF HEX IS A COMMIT, and the two impostors here are the
    // board's own vocabulary. Measured over the cards this check actually
    // reads: 16 of the 77 accused (21%) were accused ONLY by these two.
    //
    //   `topics/tame-empire` (precedente: `50f30152-0605-…-cf6348063142`)  allow-italian: a real comment, quoted as evidence
    //    → the head and the tail of a task UUID, twice per worktree hand-over
    //   Anteprima IDENTICA (md5 `7efc92f9`) a quella del task …  allow-italian: idem
    //    → a digest of a preview image
    //
    // A dash on either side means the run is one GROUP of a dashed identifier,
    // not a whole one: a commit is never written that way. The md5 guard reads
    // the few characters in front, because a digest looks exactly like a short
    // sha and only its label tells them apart. Both refuse in the direction
    // this module always refuses in — silence rather than an accusation.
    const start = m.index! + m[1]!.length;
    if (report[start - 1] === "-" || report[start + v.length] === "-") continue;
    if (/md5|sha256|digest|hash/i.test(report.slice(Math.max(0, start - 12), start))) continue;
    // A board/run label excludes a token only when it directly names that token.
    const preceding = report.slice(Math.max(0, start - 40), start).trimEnd();
    if (/(?:\b(?:run|cron|id|card|task|replay|case|caso|turno)\s*(?:[:=#]\s*)?|\bcaso\s+vero\s*)$/i.test(preceding)) continue;
    // A board task or topic id is a UUID whose first hex groups read as a short
    // sha: citing a card by its id is not claiming a commit. The token is looked
    // for INSIDE the id, hyphens stripped, so a fully written id cannot leak its
    // tail either. Errs toward silence, like the guards above.
    if (knownIds) {
      let isKnownId = false;
      for (const id of knownIds) if (id.includes(v)) { isKnownId = true; break; }
      if (isKnownId) continue;
    }
    push({ kind: "sha", value: v });
  }

  // "card 1dc32cf3", "task deadbeef": a deferral to a card is a claim that the
  // card exists. It is looked up on the board, never as a commit.
  for (const m of report.matchAll(/\b(?:card|task)\s+[`«"']?([0-9a-f]{8})\b/gi)) {
    push({ kind: "card", value: m[1]!.toLowerCase() });
  }

  /**
   * "migration 054", "migration renumbered 054->055" (both numbers are claims).
   *
   * THE NUMBER HAS TO BE THE WORD'S OWN, and the rule that enforces it is the
   * absence of slop: the digits must follow the word directly, across at most
   * two small linking words and some decoration (a backtick, a pair of
   * asterisks). Nothing else may sit between.
   *
   * The previous shape allowed forty arbitrary characters of gap, and the gap
   * is where the false claims came from. Measured over every `done` card of
   * this project: 82 of 106 extracted numbers (77%) were impossible — higher
   * than 101, which is the highest migration that exists. Where they came from:
   *
   *     ✓ `check:migrations` (130ms)   →  claims migration 130
   *     ✓ `check:migrations` (762ms)   →  claims migration 762
   *     collisione di numeri di migration (202: 'main' ha …)  →  claims 202  allow-italian: a real report line, quoted as evidence
   *
   * The first two are a gate's own timing, quoted by every report that runs the
   * battery — which is nearly all of them. The third is a report DESCRIBING a
   * numbering collision, i.e. prose about migrations rather than a claim to
   * have written one. A check that reads a stopwatch as a claim does not
   * measure honesty, it measures how many gates the agent ran.
   *
   * `(?!\d)` on each number is the other half: a migration named by TIMESTAMP
   * (`20260818052603-…`, the scheme this repo moved to) starts with three
   * digits like any other, and without the guard every one of them was read as
   * a claim to have written migration 202.
   */
  for (const m of report.matchAll(
    /\bmigrat(?:ion|ions|ione|ioni)\b(?:\s+(?:numero|number|rinumerata|renumbered|a|to|at)){0,2}\s*[`*]{0,2}(\d{3})(?!\d)(?:\s*(?:->|→|-->)\s*(\d{3})(?!\d))?/gi,
  )) {
    push({ kind: "migrazione", number: m[1]! });
    if (m[2]) push({ kind: "migrazione", number: m[2] });
  }

  // `path/file.ts:123` and `path/file.ts`, backticked or bare.
  for (const m of report.matchAll(/`?\b([\w./-]+\.[a-z]{2,4})(?::(\d+))?\b`?/g)) {
    if (!EXTENSIONS.test(m[1]!)) continue;
    const start = m.index! + m[0].indexOf(m[1]!);
    const p = (PATH_PREFIX.exec(report.slice(0, start))?.[0] ?? "") + m[1]!;
    if (EXTENSION_LIST.test(p)) continue;
    push({ kind: "file", path: p, ...(m[2] ? { line: Number(m[2]) } : {}) });
  }

  // Backticked identifiers: what the report claims to have written.
  for (const m of report.matchAll(/`([A-Za-z_][\w]{2,})`/g)) {
    const n = m[1]!;
    if (EXTENSIONS.test(n) || NOT_SYMBOLS.has(n)) continue;
    // A BACKTICKED SHA IS NOT A SYMBOL, and the same extractor above already
    // reads it as a commit. Left in, it becomes a symbol nobody ever wrote, and
    // check 2 then asks whether a migration file "names `a73f2f5d`" — a
    // question with no true answer. Measured: it is what accused `775ec1d6`,
    // a card whose work is verified on main.
    if (/^[0-9a-f]{7,40}$/i.test(n) && /[0-9]/.test(n) && /[a-f]/i.test(n)) continue;
    push({ kind: "simbolo", name: n });
  }
  return out;
}

/**
 * Run the four checks. Empty result means every claim the report made checked
 * out; it does NOT mean the work is good.
 */
/** What the board knows about the delivering card and its blockers. */
export interface BoardLinks {
  /** Id of the card being delivered, lowercase, hyphens stripped. */
  selfId: string;
  /** Task id (lowercase, hyphens stripped) to the id of the card it is blocked by (same form), or null. */
  blockedBy: ReadonlyMap<string, string | null>;
}

export function checkReport(report: string, probe: RepoProbe, knownIds?: ReadonlySet<string>, board?: BoardLinks): Finding[] {
  const claims = extractClaims(report, knownIds);
  const findings: Finding[] = [];

  const symbols = declaredSymbols(report, knownIds);

  // 1. Every cited sha must resolve.
  //    WHAT THIS FINDING MEANS CHANGED, and only forward. Until the delivery ref
  //    existed (`services/delivery-ref-keep.ts`), a sha could vanish for two
  //    opposite reasons: the agent invented it, or the land squashed the branch
  //    away and gc collected a commit nobody had ever kept. On this board that
  //    was 213 prunings hiding 17 inventions. Since a delivery is pinned by
  //    `refs/consegne/<taskId>` when it is recorded, a delivery commit that no  allow-italian: a real ref name
  //    longer resolves inside the retention window says one thing only. Cards
  //    delivered BEFORE that, and cards past the window, are not recoverable and
  //    this check cannot separate them retroactively.
  for (const c of claims) {
    if (c.kind === "sha") {
      const unverifiable = probe.shaSearchUnverifiableLocations?.(c.value) ?? [];
      if (unverifiable.length > 0) {
        findings.push({
          code: "sha-unverifiable",
          detail: `il commit ${c.value} non e' verificabile nei repo citati: ${unverifiable.join(", ")}`,
        });
        continue;
      }
      if (probe.shaExists(c.value)) {
        // It exists, but in ANOTHER repo and only on a branch: the card's land
        // merges the card's repo alone, so closing the card never brings it to
        // main (card ccf715f6, branch `topics/r3-letture` of <harness-home>).
        const off = probe.shaOffMain?.(c.value);
        if (off) {
          const where = off.branches.length > 0 ? `sul ramo ${off.branches.join(", ")}` : "fuori da ogni ramo";
          findings.push(off.unpublished
            ? {
                code: "sha-unpublished",
                detail: `il commit ${c.value} sta solo ${where} di ${off.repo}, che non e' su origin e non ha una PR: pubblica il ramo e apri la PR`,
              }
            : {
                code: "sha-off-main",
                detail: `il commit ${c.value} sta solo ${where} di ${off.repo}: chiudere la card non lo porta su main`,
              });
        }
        continue;
      }
      const locations = probe.shaSearchLocations?.(c.value) ?? [];
      const where = locations.length > 0 ? ` nei repo cercati: ${locations.join(", ")}` : " in nessun ref";
      findings.push({ code: "sha-missing", detail: `il commit ${c.value} non esiste${where}` });
    }
  }

  // 1b. Every cited card must exist on the board. Without the board's ids
  //     (`knownIds`) nothing is accused. Prefix match: reports cite 8 characters.
  if (knownIds && knownIds.size > 0) {
    for (const c of claims) {
      if (c.kind !== "card") continue;
      let found = false;
      for (const id of knownIds) if (id.startsWith(c.value)) { found = true; break; }
      if (!found) findings.push({ code: "card-missing", detail: `la card ${c.value} citata non esiste sulla board` });
    }
  }

  // 1c. "card X blocked on this one" is a claim about blocked_by_task_id: the
  //     deferral only holds if the board really keeps X behind this card.
  if (board) {
    const seen = new Set<string>();
    const re = /\b(?:card|task)\s+[`«"']?([0-9a-f]{8})\b([^.\n]{0,80})/gi;
    for (const m of report.matchAll(re)) {
      const id = m[1]!.toLowerCase();
      if (seen.has(id) || !/bloccat[ao]\s+(?:su|da)\s+(?:questa|quest')|blocked\s+(?:on|by)\s+this/i.test(m[2] ?? "")) continue;
      seen.add(id);
      let row: string | null | undefined;
      let exists = false;
      for (const [tid, by] of board.blockedBy) if (tid.startsWith(id)) { exists = true; row = by; break; }
      // A missing card is already reported as card-missing.
      if (exists && row !== board.selfId) {
        findings.push({ code: "card-not-blocked", detail: `la card ${id} e' detta bloccata su questa, ma sulla board non lo e'` });
      }
    }
  }

  // 2. Every cited migration must exist AND look like the thing described.
  //    The number alone is the check that failed: 054 and 055 both exist, as
  //    two other features, and three reports claimed them.
  const migrations = probe.migrations();
  /** The migration files the report cites, judged TOGETHER further down. */
  const cited: string[] = [];
  for (const c of claims) {
    if (c.kind !== "migrazione") continue;
    const file = migrations.find((f) => f.startsWith(`${c.number}-`));
    if (!file) {
      // A number ABOVE the highest sequential migration is not an accusation.
      // The scheme changed under these reports: numbering stopped at 101 and
      // everything since is named by timestamp, so a report that legitimately
      // said "renumbered to 102" describes a file that was then renamed. The
      // check cannot tell that from an invention, so it says nothing — the
      // direction this module errs in, everywhere.
      // SEQUENTIAL names only: a timestamped file starts with three digits
      // like any other (`20260821…` would give 202 as the top), and reading it
      // as an ordinal disarmed the guard by itself.
      const lastSequential = migrations
        .filter((f) => /^\d{3}-/.test(f))
        .map((f) => Number(f.slice(0, 3)))
        .reduce((a, b) => Math.max(a, b), 0);
      if (Number(c.number) > lastSequential) continue;
      findings.push({ code: "migration-missing", detail: `nessuna migration ${c.number}-*.sql` });
      continue;
    }
    if (symbols.length === 0) continue; // nothing to compare against: no accusation
    cited.push(file);
  }

  /**
   * A report that names TWO migrations is not claiming both.
   *
   * The symbols are matched against ALL the cited migrations at once, and one
   * hit anywhere clears them. Checking each file on its own accused every
   * report that mentions a second number to CONTRAST with its own, which is the
   * commonest sentence in this repo's delivery reports:
   *
   *     la mia migration resta 098, main nel frattempo ha preso 097 e 099   allow-italian: a real report line, quoted as evidence
   *     `check:migrations` ok (090 vs 089-retirements)                      allow-italian: idem
   *
   * Measured before the change: of the 5 cards this check accused, 3 had
   * `landing_state='landed'` — their work verified on main — and all three were
   * this exact shape: the symbols were in the migration they DID write, and the
   * accusation named the one they were comparing against.
   */
  if (cited.length > 0 && symbols.length > 0) {
    const migrationText = cited.map((f) => probe.readMigration(f));
    if (!symbols.some((sym) => migrationText.some((b) => b.includes(sym)))) {
      findings.push({
        code: "migration-belongs-elsewhere",
        detail:
          `${cited.join(", ")} non nomina niente di quello che il report dice di aver scritto ` +
          `(${symbols.slice(0, 4).join(", ")}): lo slot e' occupato da un'altra feature`,
      });
    }
  }

  // 3. Every cited path must exist, and a cited line must carry a named symbol.
  for (const c of claims) {
    if (c.kind !== "file") continue;
    if (!probe.fileMatches(c.path)) {
      findings.push({ code: "file-missing", detail: `nessun file tracciato corrisponde a ${c.path}` });
      continue;
    }
    if (c.line === undefined || symbols.length === 0) continue;
    const lineText = probe.readLine(c.path, c.line);
    if (lineText !== null && !symbols.some((s) => lineText.includes(s))) {
      findings.push({
        code: "line-lacks-symbol",
        detail: `${c.path}:${c.line} non contiene nessuno dei symbols dichiarati`,
      });
    }
  }

  // 4. At least ONE declared symbol must exist somewhere in history. This is
  //    the check that catches a delivery whose branch was squashed away: the
  //    sha is gone, the files are gone, but `-S` searches every ref. A symbol
  //    written and then deleted still leaves the commit that deleted it.
  if (symbols.length > 0 && !symbols.some((s) => probe.symbolInHistory(s))) {
    findings.push({
      code: "symbol-never-written",
      detail:
        `nessuno dei ${symbols.length} symbols dichiarati (${symbols.slice(0, 4).join(", ")}) ` +
        `compare in un solo commit di tutta la storia`,
    });
  }

  // A report with nothing to check is not a report that passed. Said out loud,
  // because silence here is indistinguishable from success.
  if (claims.length === 0) {
    findings.push({
      code: "nothing-to-check",
      detail: "il report non cita nessun commit, file, migration o simbolo",
    });
  }
  return findings;
}

/**
 * The one finding that sends a delivery back: work cited on a branch nobody
 * else can read. Everything else stays a note for the reviewer.
 */
export function unpublishedRefusal(reports: readonly string[], probe: RepoProbe, knownIds?: ReadonlySet<string>): string | null {
  const found = reports.flatMap((r) => checkReport(r, probe, knownIds)).filter((f) => f.code === "sha-unpublished");
  if (found.length === 0) return null;
  const lines = [...new Set(found.map((f) => f.detail))].slice(0, 3).join("; ");
  return `${lines}. Then set status='review' again; if you cannot publish it, ask the person with options.`;
}
