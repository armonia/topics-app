/**
 * Branch state relative to `main`, read from the PROJECT repo so it stays
 * correct even after the worktree dir was removed (the ghost case). The worktree
 * GC uses it to decide when a branch holds nothing to lose.
 *
 * "merged" means "nothing unique to lose", TRUE in two cases:
 *   1. the branch tip is a git-ancestor of main (classic merge / fast-forward);
 *   2. the branch was SQUASH-landed — its tip is NOT an ancestor, but every
 *      unique SOURCE file it changed is already byte-identical on main.
 *
 * Case (2) is the fix for worktree/branch pile-up: squash landing is the default
 * path, so a landed task's branch is never a git-ancestor of main and, without
 * (2), leaks its worktree + branch forever (the "unmerged"-by-ancestry pile-up).
 *
 * Generated / lockfile / lockstep-version paths are ignored when comparing
 * content: they carry no task-unique work and every branch differs in them
 * (auto-bumped version, rebuilt bundle, relocked deps), so counting them would
 * make (2) never fire. A real dependency change always shows up in source too,
 * so ignoring the manifest stays safe — genuine work keeps the branch "unmerged".
 * A branch that changed ONLY such paths is compared on them: then they are its work.
 */

import { commitIsIn, listOwnCommits, type GitRunner } from "./own-commits";
import { SPAWN_TIMEOUT, runBounded } from "../lib/bounded-spawn";
import { changeUndoneOn, someHunkUndoneOn, workBaseOnMain } from "./change-undone";
import { runGit } from "../lib/run-git";
import { integrationBranch } from "./integration-branch";

/** Generated, build-output, lockfile and lockstep-version paths — never unique work. */
const NOISE_RE =
  /(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|package\.json|tauri\.conf\.json|Cargo\.toml)$|(^|\/)(public|dist|node_modules)\//;

/** Drop generated/version/lock paths → only files whose diff would be real work. */
export function filterUniqueSourceFiles(paths: string[]): string[] {
  return paths.map((p) => p.trim()).filter((p) => p.length > 0 && !NOISE_RE.test(p));
}

/**
 * IL SEAM DEL GIT, e perche' non basta che ci sia in `own-commits`.
 *
 * Queste due funzioni spawnavano `git` direttamente. Finche' l'unico chiamante
 * era l'audit — che gira su repo veri — andava bene. Poi `task-automerge` ha
 * cominciato a usare `commitStatusFromRepo`, e i suoi test iniettano un git
 * FINTO (`fakeGit`) per descrivere scenari che su un repo vero costerebbero
 * dieci commit di impalcatura: quel finto veniva scavalcato, e un test che
 * descriveva «ramo potato, commit dentro main» chiamava git per davvero
 * ottenendo un esito che non c'entrava con lo scenario.
 *
 * `runGit` opzionale con default al git vero: chi non lo passa (l'audit, il GC)
 * si comporta esattamente come prima.
 */
export async function gitExit(cwd: string, args: string[], run?: GitRunner): Promise<number> {
  if (run) {
    try { return (await run(cwd, args)).code; } catch { return 1; }
  }
  return (await runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.query })).code;
}

/**
 * The main a landing verdict is asked of. "Landed" means on origin/main: a
 * merge that only sits on this disk's main (card 48588f6e, 2026-11-12) is not
 * published, and the next land would publish it with nobody looking. A repo
 * with no origin main has no published one, and its local main is the product.
 */
export async function publishedMainRef(repoPath: string, run?: GitRunner): Promise<string> {
  const trunk = await integrationBranch(repoPath, run);
  if (await publishMainDisabled(repoPath, run)) return trunk;
  const remote = `refs/remotes/origin/${trunk}`;
  return (await gitExit(repoPath, ["rev-parse", "--verify", "--quiet", `${remote}^{commit}`], run)) === 0 ? remote : trunk;
}

/**
 * `git config topics.publishMain false` marks a repo whose origin does not
 * take this main (a public mirror fed by cleaned snapshots). Its local main is
 * then the truth for landed/unpushed, and nothing is ever pushed to origin.
 */
export async function publishMainDisabled(repoPath: string, run?: GitRunner): Promise<boolean> {
  const out = (await gitOut(repoPath, ["config", "--type=bool", "--get", "topics.publishMain"], run)).trim();
  return out === "false";
}

export async function gitOut(cwd: string, args: string[], run?: GitRunner): Promise<string> {
  if (run) {
    try { const r = await run(cwd, args); return r.code === 0 ? r.stdout : ""; } catch { return ""; }
  }
  return (await runGit(cwd, args, { timeoutMs: SPAWN_TIMEOUT.query })).stdout;
}

/**
 * «QUEL commit è dentro `mainRef`?» — la domanda che un land deve fare su se
 * stesso prima di dichiararsi riuscito.
 *
 * Ancestralità pura, nessuna euristica di contenuto: qui non si indovina se un
 * lavoro sia stato riportato altrove (per quello c'è `commitStatusFromRepo`), si
 * chiede se ESATTAMENTE il commit di fusione appena creato sia raggiungibile da
 * main. Un `git merge` uscito zero non lo dice: dice che una fusione è riuscita,
 * non su quale ramo — e un checkout parcheggiato altrove, o un worktree
 * usa-e-getta mai ricucito, fanno la differenza fra il lavoro nel prodotto e il
 * lavoro perso in silenzio (13/08, tre card).
 *
 * `null` = git non ha risposto (commit sconosciuto, `mainRef` assente, repo
 * illeggibile): «non lo so», mai un sì. Il `1` di git è invece un no vero e
 * proprio, e per questo qui non si passa da `gitExit`, che sul fallimento dello
 * spawn restituirebbe 1 — cioè trasformerebbe un «non lo so» in un'accusa.
 */
export async function commitIsAncestor(
  repoPath: string,
  commit: string,
  mainRef = "main",
): Promise<boolean | null> {
  // Stays on `runBounded` on purpose: `runGit` folds a failed spawn into exit 1,
  // which here would read as a verified "not an ancestor". This one needs
  // the spawn failure to stay `null` ("cannot tell").
  const { exitCode } = await runBounded(["git", "-C", repoPath, "merge-base", "--is-ancestor", commit, mainRef], {
    stdout: "ignore", timeoutMs: SPAWN_TIMEOUT.query,
  });
  if (exitCode === 0) return true;
  if (exitCode === 1) return false;
  return null;
}

export type BranchStatus = "gone" | "merged" | "unmerged";

/**
 * What a single COMMIT can answer — the branch verdicts plus one only a commit
 * can give.
 *
 * `empty` is NOT a fourth flavour of "merged": it says the commit carries no
 * source change at all, so it can neither confirm nor deny that the work
 * reached main. It used to be answered "merged" — "nothing to lose" — and for a
 * worktree sweep that is harmless. For the board it is not: the pattern "push
 * an empty commit to retrigger the checks" puts a no-op on the tip of the
 * delivery branch, and the card then read `landed` over 958 lines that were
 * still outside main (task 53fc5aed, 2026-09-09). Whoever asks must decide what
 * an empty answer means for them; the audit re-asks the BRANCH.
 *
 * It lives apart from `BranchStatus` because a BRANCH is never empty in this
 * sense, and because that union is cross-assigned to the worktree sweep's own
 * three-value type: widening it there would have made every caller of a
 * different question absorb an answer it cannot get.
 *
 * `reverted`: the commit reached main (ancestry or the land's copy) and its
 * change was undone afterwards. Not "merged": the work is not in the product.
 */
export type CommitStatus = BranchStatus | "empty" | "reverted";

export async function branchStatusFromRepo(
  repoPath: string,
  branch: string | null,
  mainRef = "main",
): Promise<BranchStatus> {
  if (!branch) return "gone";
  if ((await gitExit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) !== 0) return "gone";
  return statusOfExistingRef(repoPath, branch, mainRef);
}

/**
 * Il verdetto per UN COMMIT di consegna, che è una domanda DIVERSA da quella su
 * un branch. Serve all'audit degli atterraggi: il ramo di una card viene potato
 * appena atterra, quindi l'unica maniglia durevole su «cosa ha consegnato» è il
 * commit (l'oggetto sopravvive: `gc.pruneExpire` qui è 90 giorni).
 *
 * Perché non la stessa strada del branch: quella confronta `main...<ref>`, cioè
 * TUTTO ciò che il ramo ha di suo dal punto in cui ha forkato. Su un ramo nato
 * dall'HEAD del checkout condiviso quella gamma ingloba i commit di un'altra
 * sessione — misurato l'11/08 sulla consegna `8d92173c`: 90 file, di cui 3 suoi.
 * Il confronto trovava differenze (quelle degli altri) e stampava `unlanded` su
 * un lavoro che su main c'era. Un semaforo che dice rosso anche sul verde non lo
 * guarda più nessuno, ed è esattamente com'è finito.
 *
 * Tre modi di essere dentro, in ordine di costo:
 *   1. il commit è ANTENATO di main (merge o fast-forward classico);
 *   2. su main c'è la sua COPIA — stesso autore-data e stesso oggetto. Il land
 *      RICOPIA i commit della card (`cherry-pick … -C <sha>`, che tiene
 *      messaggio e autore) invece di fonderli, quindi la copia atterrata ha un
 *      altro sha e la discendenza non la vede. Non si riconosce dal patch-id: il
 *      pick ADATTA il commit al main del momento;
 *   3. il CONTENUTO del suo cambiamento è già su main — ogni file che il commit
 *      tocca è identico di là. Copre lo squash-land e la rimessa a mano.
 *
 * `gone` = l'oggetto non è più nel repo: la domanda non si può rispondere, e
 * dirlo è meglio che rispondere «non atterrato».
 */
export async function commitStatusFromRepo(
  repoPath: string,
  commit: string | null,
  mainRef = "main",
  /** Iniettato dai test di chi chiama; assente = `git` vero, come prima. */
  runGit?: GitRunner,
): Promise<CommitStatus> {
  if (!commit) return "gone";
  if ((await gitExit(repoPath, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], runGit)) !== 0) return "gone";

  // WHAT THE COMMIT ITSELF BRINGS. For a plain commit, its diff from its
  // parent. For a MERGE, the diff from the side it merged in (`^2`): a
  // "Merge main" on a card branch has main as second parent, and its diff from
  // the first parent is main's own files, which are on main by definition. Read
  // that way, the delivery of card 48588f6e (`5e3bdd62`, a "Merge main") said
  // `merged` over a branch that never landed. From `^2` it says what the branch
  // adds over the main it merged, which is the card's work.
  const parents = (await gitOut(repoPath, ["rev-list", "--parents", "-n", "1", commit], runGit)).trim().split(/\s+/).slice(1);
  const base = parents.length > 1 ? `${commit}^2` : parents.length === 1 ? `${commit}^` : null;
  // Ancestry and the twin copy prove the change REACHED main, not that it is
  // still there: a revert leaves both standing (`change-undone.ts`).
  // Asked of the last commit AND of the whole work since the fork: undoing a branch of several commits leaves the
  // last patch alone unable to say so.
  const undone = async () => {
    if (base !== null && (await changeUndoneOn(repoPath, base, commit, mainRef, runGit)) === true) return true;
    const fork = await workBaseOnMain(repoPath, commit, mainRef, runGit);
    return !!fork && (await changeUndoneOn(repoPath, fork, commit, mainRef, runGit)) === true;
  };

  // (1) Discendenza. La domanda sta in `commitIsIn` perché non è solo di qui: il
  // cancello del land la fa per decidere se c'è qualcosa da pubblicare, questo
  // per decidere se c'è qualcosa da rifare. Due copie che divergono vogliono dire
  // ridispacciare ciò che il land ha appena chiuso.
  if ((await commitIsIn(repoPath, commit, mainRef, { runGit })) === true) return (await undone()) ? "reverted" : "merged";

  // A MERGE commit cannot speak for the branch under it. The realign step puts
  // "bring origin/main into the branch" on the tip: its diff against the first
  // parent is main's own commits, identical on main by construction, so check
  // (3) would acquit a branch whose work is still outside (task 7dd1601a). Same
  // answer as an empty commit: the audit then asks the branch.
  if ((await gitOut(repoPath, ["rev-list", "--parents", "-n", "1", commit], runGit)).trim().split(/\s+/).length > 2) return "empty";

  // (2) La copia ricopiata dal land. `-F` perché l'oggetto di un commit è prosa
  // e contiene parentesi, backtick e accenti: come regex sarebbe un'altra
  // domanda, e a volte un errore.
  const head = (await gitOut(repoPath, ["log", "-1", "--format=%at%x09%s", commit], runGit)).trim();
  const tab = head.indexOf("\t");
  const at = tab > 0 ? head.slice(0, tab) : "";
  const subject = tab > 0 ? head.slice(tab + 1) : "";
  if (at && subject) {
    const twins = (await gitOut(repoPath, ["log", mainRef, "-F", `--grep=${subject}`, "--format=%at%x09%s"], runGit))
      .split("\n").map((l) => l.trim());
    if (twins.includes(`${at}\t${subject}`)) return (await undone()) ? "reverted" : "merged";
  }

  // (3) Il contenuto del SUO cambiamento, non di tutto il ramo. Su un commit
  // radice `^` non esiste: `show` lo elenca comunque.
  const ownDiff = base ? await gitOut(repoPath, ["diff", "--name-only", base, commit], runGit) : "";
  const changed = filterUniqueSourceFiles(
    (ownDiff.trim() ? ownDiff : await gitOut(repoPath, ["show", "--format=", "--name-only", commit], runGit)).split("\n"),
  );
  // Generated noise only, or nothing at all: "every file it touches is also
  // on main" is vacuously true, so this commit answers nothing. See `empty`.
  if (changed.length === 0) return "empty";
  // `git diff --quiet` esce 0 quando NON c'è differenza sui path dati.
  return (await gitExit(repoPath, ["diff", "--quiet", commit, mainRef, "--", ...changed], runGit)) === 0 ? "merged" : "unmerged";
}

/**
 * Il branch esiste DAVVERO nel repo? Un `git rev-parse --verify` e basta.
 *
 * Esiste separato da `branchStatusFromRepo` perché a volte serve solo il fatto
 * nudo — «il ref risolve, sì o no» — senza il giudizio su main, e soprattutto
 * senza collassare «non c'è» e «non ho potuto guardare» nello stesso valore:
 * chi compone il messaggio di abbandono (task `5770b9de`) deve poter distinguere
 * un branch assente da un repo non raggiungibile, perché il primo è un allarme e
 * il secondo è ignoranza.
 */

export async function branchExistsInRepo(repoPath: string, branch: string | null): Promise<boolean> {
  if (!branch) return false;
  return (await gitExit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) === 0;
}

/**
 * Quanti commit ha il branch OLTRE `mainRef`. `null` = non contabile (branch
 * assente, `mainRef` inesistente, git in errore) — mai `0`, che vorrebbe dire
 * «verificato: non contiene niente» ed è un'affermazione diversa.
 */
export async function countCommitsAhead(
  repoPath: string,
  branch: string | null,
  mainRef = "main",
): Promise<number | null> {
  if (!branch) return null;
  const out = (await gitOut(repoPath, ["rev-list", "--count", `${mainRef}..${branch}`])).trim();
  return /^\d+$/.test(out) ? Number.parseInt(out, 10) : null;
}

/**
 * Full SHA of a commit-ish, or null when the repo doesn't have it. Used to
 * snapshot what a task delivered: the branch is reaped on landing, the SHA is
 * what survives.
 */
export async function resolveCommit(repoPath: string, ref: string): Promise<string | null> {
  const sha = (await gitOut(repoPath, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** The shared verdict for a ref that is known to exist. */
async function statusOfExistingRef(repoPath: string, ref: string, mainRef: string): Promise<BranchStatus> {
  const branch = ref;
  // (1) Classic ancestry: the tip is already on main.
  if ((await gitExit(repoPath, ["merge-base", "--is-ancestor", branch, mainRef])) === 0) return "merged";

  // The content comparison is only meaningful with a shared history; an
  // unrelated branch is left "unmerged" (never reaped by the GC).
  if ((await gitExit(repoPath, ["merge-base", branch, mainRef])) !== 0) return "unmerged";

  // (2) Squash-landed: `main...branch` is the branch's OWN changes since it
  // forked, so a branch merely BEHIND main (main evolved those files) still
  // shows a diff and stays "unmerged". If every unique source file it touched is
  // already identical on main, the branch holds nothing to lose.
  const own = (await gitOut(repoPath, ["diff", "--name-only", `${mainRef}...${branch}`]))
    .split("\n").map((p) => p.trim()).filter((p) => p.length > 0);
  if (own.length === 0) return "merged"; // the branch changes nothing since it forked
  // Noise is ignored NEXT TO a source change (every branch relocks, bumps, rebuilds).
  // When noise is ALL the branch changed, it is the branch's whole work (a relock,
  // an asset under some `public/`), so it must be on main too: judged "merged" on
  // the filtered list alone, the GC reaped it and deleted its only ref.
  const source = filterUniqueSourceFiles(own);
  const compared = source.length > 0 ? source : own;

  // `git diff --quiet` exits 0 when there is NO difference for the given paths.
  const differs = await gitExit(repoPath, ["diff", "--quiet", branch, mainRef, "--", ...compared]);
  return differs === 0 ? "merged" : "unmerged";
}

/**
 * Content check for a branch whose commits are not ancestors of `mainRef`
 * (squash-merged PR): true when every file the branch changed since its
 * merge-base is identical on `mainRef`. A false positive here lets the land
 * reap a branch whose work is NOT on main, so the check is deliberately strict:
 *  - NUL-separated, untrimmed paths (`-z`): no quoting of non-ASCII or quotes,
 *    no stripped trailing spaces;
 *  - `--no-renames`: a rename lists both the old and the new path;
 *  - NO noise filter (public/, package.json, ...): one extra file is harmless,
 *    one missing file closes a card by mistake;
 *  - paths are passed as literals from the repository root (`top`: the project may be a
 *    subfolder), never as pathspec patterns.
 * An empty list is NOT proof, so it answers false.
 */
export async function branchContentIsOnMain(
  repoPath: string,
  branch: string,
  mainRef = "main",
  runGit?: GitRunner,
): Promise<boolean> {
  const changed = (await gitOut(repoPath, ["diff", "--name-only", "-z", "--no-renames", `${mainRef}...${branch}`], runGit))
    .split("\0")
    .filter((p) => p.length > 0);
  if (changed.length === 0) return false;
  const literal = changed.map((p) => `:(top,literal)${p}`);
  // macOS defaults to core.precomposeunicode=true, which rewrites argv pathspecs to NFC: a path stored
  // in NFD (committed from Linux or the web) would then match nothing and `--quiet` would exit 0.
  return (await gitExit(repoPath, ["-c", "core.precomposeunicode=false", "diff", "--quiet", branch, mainRef, "--", ...literal], runGit)) === 0;
}

/** How many commits of `mainRef` `branchContentWasOnMain` inspects at most: a bound, not a guess. */
const WAS_ON_MAIN_CANDIDATES = 200;

/**
 * The squash check of `branchContentIsOnMain`, asked of main's HISTORY instead of its tip.
 *
 * A pull request squash-merged on GitHub, after which main kept editing the same files: the
 * tip no longer matches the branch, so the tip check says "not on main", the land tries to
 * bring main into the branch, conflicts, and pulls a card that was already done back to In
 * Progress (card 360127d1, 2026-11-15, PR #1106).
 *
 * The proof: a commit C of `mainRef` that descends from the merge-base and at which every
 * file the branch changed is identical to the branch. Merging the branch into C then gives C
 * back (those files are equal on both sides, every other file is the base on the branch
 * side), so the branch holds nothing C lacks, and C is inside main. The same strictness as
 * the tip check: literal paths, no renames, no noise filter, and an empty list proves
 * nothing.
 */
export async function branchContentWasOnMain(
  repoPath: string,
  branch: string,
  mainRef = "main",
  runGit?: GitRunner,
): Promise<boolean> {
  const base = (await gitOut(repoPath, ["merge-base", mainRef, branch], runGit)).trim();
  if (!base) return false;
  const changed = (await gitOut(repoPath, ["diff", "--name-only", "-z", "--no-renames", base, branch], runGit))
    .split("\0")
    .filter((p) => p.length > 0);
  if (changed.length === 0) {
    // No file changed since the fork point: either the branch never carried
    // anything, or it already took back everything the card had done (the work
    // reached main through a squash, then the land merged `origin/main` into the
    // branch, so the branch tree is the fork tree again). Merging the branch into
    // `mainRef` would change nothing, so there is nothing to lose. An empty list
    // alone does NOT prove it (git in error returns empty): equal trees do, with
    // both ids read and non-empty; any other outcome stays "don't know".
    const [baseTree, branchTree] = await Promise.all([
      gitOut(repoPath, ["rev-parse", `${base}^{tree}`], runGit),
      gitOut(repoPath, ["rev-parse", `${branch}^{tree}`], runGit),
    ]);
    const a = baseTree.trim();
    return /^[0-9a-f]{40,64}$/.test(a) && a === branchTree.trim();
  }
  const literal = changed.map((p) => `:(top,literal)${p}`);
  // Only main's own line after the fork, and only commits that touched those files: the
  // content can only have become equal at one of them.
  const candidates = (await gitOut(repoPath, [
    "-c", "core.precomposeunicode=false",
    "rev-list", "--first-parent", `-n${WAS_ON_MAIN_CANDIDATES}`, `${base}..${mainRef}`, "--", ...literal,
  ], runGit)).split("\n").map((s) => s.trim()).filter(Boolean);
  for (const sha of candidates) {
    if ((await gitExit(repoPath, ["merge-base", "--is-ancestor", base, sha], runGit)) !== 0) continue;
    const same = await gitExit(repoPath, ["-c", "core.precomposeunicode=false", "diff", "--quiet", branch, sha, "--", ...literal], runGit);
    if (same !== 0) continue;
    // C held the work, but main may have taken some of it back since (a `git revert C`, or one
    // edit of two removed from a file): then landing again is real work, and "nothing" would
    // close the card without it. Asked hunk by hunk, so an edit undone inside a busy file counts;
    // "cannot tell" is not a yes.
    return (await someHunkUndoneOn(repoPath, base, branch, mainRef, literal, runGit)) === false;
  }
  return false;
}

/** Quanto ha prodotto un worktree rispetto al punto in cui ha forkato. */
export interface WorktreeDiffStat {
  /** Il commit PROPRIO più recente, o `null` se il worktree non ne ha nessuno. */
  commit: string | null;
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface WorktreeDiffStatOptions {
  /** Il branch del worktree. Assente ⇒ letto da `HEAD` (detached ⇒ non misurabile). */
  branch?: string | null;
  /** Il branch d'integrazione. Default `main`. */
  mainRef?: string;
}

/**
 * L'albero vuoto, per il caso in cui il commit più vecchio è la RADICE e quindi
 * non ha un padre da cui misurare. Si chiede a git invece di incollare
 * `4b825dc…`, che è la costante di sha1 e su un repo sha256 non esiste.
 */
async function emptyTree(cwd: string): Promise<string | null> {
  const sha = (await gitOut(cwd, ["hash-object", "-t", "tree", "/dev/null"])).trim();
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/**
 * La fotografia di un worktree a fine turno: commit di consegna e diffstat del
 * lavoro SUO. È il numero che il confronto del fan-out mostra accanto a ogni
 * tentativo — cioè quello con cui l'umano sceglie il vincitore.
 *
 * Conta SOLO il lavoro COMMITTATO — di proposito. Il contratto della board è che
 * una consegna è ciò che sta su un commit (`review_needs_commit`); contare anche
 * il working tree farebbe apparire "3 file, +120" un tentativo che non ha
 * consegnato niente, e l'umano sceglierebbe un branch vuoto.
 *
 * La base NON è il merge-base con main: il worktree di un tentativo nasceva da
 * `baseRef: "HEAD"` sul checkout condiviso (ora parte da `main`, vedi
 * `worktree-base-ref.ts`, ma i rami già esistenti restano), quindi
 * `merge-base(main, HEAD)..HEAD`
 * ingloba i commit dell'altra sessione che stava parcheggiata lì e attribuisce
 * al tentativo il lavoro di qualcun altro. È la stessa bugia della consegna
 * (task `95518dab`), su un'altra superficie: si chiude allo stesso modo, cioè
 * chiedendo a `own-commits` quali commit sono PROPRI e misurando dal PADRE del
 * più vecchio di loro.
 *
 * CONTRATTO: `null` = non misurabile (HEAD staccato, git in errore, cartella
 * sparita) — mai uno zero, che dice «misurato: non ha prodotto niente».
 */
export async function worktreeDiffStat(
  cwd: string,
  opts: WorktreeDiffStatOptions = {},
): Promise<WorktreeDiffStat | null> {
  const mainRef = opts.mainRef ?? "main";

  // Senza sapere QUALE branch si sta misurando non si può sapere cosa è suo: un
  // HEAD staccato non è misurabile, e dirlo è meglio di rivendicare tutto.
  const branch = opts.branch ?? (await gitOut(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
  if (!branch) return null;

  const own = await listOwnCommits(cwd, branch, { mainRef });
  if (own === null) return null; // git ha sbagliato: nessun numero, non uno zero
  const head = own[0];
  const oldest = own.at(-1);
  if (!head || !oldest) return { commit: null, filesChanged: 0, insertions: 0, deletions: 0 };

  // Il padre del più vecchio commit proprio è il punto in cui il lavoro di
  // QUESTA card comincia; se quel commit è la radice del repo, il "prima" è
  // l'albero vuoto.
  const base = (await resolveCommit(cwd, `${oldest}^`)) ?? (await emptyTree(cwd));
  if (!base) return null;

  const numstat = await gitOut(cwd, ["diff", "--numstat", base, head]);
  let filesChanged = 0, insertions = 0, deletions = 0;
  for (const line of numstat.split("\n")) {
    if (!line.trim()) continue;
    const [add, del] = line.split("\t");
    filesChanged++;
    // I binari escono come `-\t-`: contano come file toccato, non come righe.
    insertions += Number.parseInt(add ?? "", 10) || 0;
    deletions += Number.parseInt(del ?? "", 10) || 0;
  }
  return { commit: head, filesChanged, insertions, deletions };
}
