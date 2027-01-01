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

import { commitIsIn, type GitRunner } from "./own-commits";
import { SPAWN_TIMEOUT } from "./bounded-spawn";
import { changeUndoneOn, workBaseOnMain } from "./change-undone";
import { runGit } from "./run-git";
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

