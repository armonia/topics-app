/**
 * I permessi del runtime nativo.
 *
 * Perché contano più qui che altrove: il runtime nativo esegue i tool DA SÉ.
 * Con una CLI in mezzo c'era un secondo programma che applicava le sue regole
 * anche quando le nostre erano incomplete; qui non c'è nessuno dopo di noi.
 *
 * Quello che questi test NON provano, detto per non illudersi: che un agente
 * ostile sia contenuto. Non lo è, e non può esserlo — un comando shell esce da
 * qualunque perimetro. Provano che l'ERRORE si ferma, che è la cosa che succede
 * davvero: un `rm -rf` con il percorso sbagliato, un `reset --hard` su lavoro
 * non committato.
  * @covers RT-07
  * @covers RT-12
 */
import { describe, expect, test } from "bun:test";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { makeProtectedTree } from "../../../tests/helpers/protected-folder-forms";
import { REASON_FOLDER } from "./folder-guard";
import { REASON_PUSH } from "./push-guard";
import { decide, levelFor, DEFAULT_AUTONOMY, turnTempDir, pathsCreatedBy, watchTurnCreations } from "./permissions";

describe("the refusals that hold at every level", () => {
  test("a line that names a protected folder, from the call's folder or from the home when it has none", () => {
    const tree = makeProtectedTree(realpathSync(mkdtempSync(join(tmpdir(), "topics-permissions-"))));
    const home = process.env.HOME;
    process.env.HOME = tree.home;
    try {
      const refused = { allow: false, reason: REASON_FOLDER };
      for (const level of ["auto-apply", "yolo"] as const) {
        expect(decide("bash", { command: `cat ${tree.file}` }, level, { cwd: "/" })).toEqual(refused);
        expect(decide("bash", { command: "cat plain.txt" }, level, { cwd: tree.notes })).toEqual(refused);
        expect(decide("bash", { command: "cat notes/plain.txt" }, level)).toEqual(refused);
        expect(decide("bash", { command: "cat notes/letter.txt" }, level)).toEqual({ allow: true });
        expect(decide("bash", { command: "cat plain.txt" }, level, { cwd: "/" })).toEqual({ allow: true });
        expect(decide("bash", {}, level)).toEqual({ allow: true });
      }
    } finally {
      if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
      rmSync(tree.home, { recursive: true, force: true });
    }
  });

  test("a move of the server's checkout, with the folder it is in", () => {
    // As git spells it, also on Windows.
    const live = realpathSync(mkdtempSync(join(tmpdir(), "topics-permissions-live-"))).replaceAll("\\", "/");
    spawnSync("git", ["init", "-q"], { cwd: live, env: gitEnv() });
    const verdict = decide("bash", { command: "git checkout -b x" }, "yolo", { cwd: live, productionRoot: live });
    expect(verdict).toMatchObject({ allow: false, reason: expect.stringContaining(`(${live} is the checkout the Topics server runs from.)`) });
    expect(decide("bash", { command: "git status" }, "yolo", { cwd: live, productionRoot: live })).toEqual({ allow: true });
    rmSync(live, { recursive: true, force: true });
  });
});

describe("what a refusal says, whole", () => {
  const told = (command: string) => {
    const verdict = decide("bash", { command }, "auto-apply", { cwd: "/work/p" });
    return verdict.allow ? null : verdict.reason;
  };
  const because = (what: string) =>
    `Comando bloccato (${what}): è un'operazione che non si annulla, e questa conversazione non è in modalità «yolo». Se serve davvero, chiedilo all'utente.`;

  test("the options may be joined in any order, and the spaces may be more than one", () => {
    expect(told("git clean -xdf")).toBe(because("git clean -f"));
    expect(told("chmod   -R   777 .")).toBe(because("chmod -R 777"));
  });

  test("a refused push says nothing about rm; a refused rm says where it may run", () => {
    expect(told("git push origin +HEAD:main")).toBe(because(REASON_PUSH));
    expect(told("rm -rf /opt/not-ours")).toBe(`${because("rm ricorsivo o forzato")} rm su /tmp e sulle cartelle temporanee, con un percorso scritto per intero, è invece permesso.`);
  });

  test("`ask` says what may be done and what to do instead", () => {
    expect(decide("bash", { command: "ls" }, "ask")).toEqual({
      allow: false,
      reason: "Questa conversazione è in modalità «chiedi prima»: puoi leggere e cercare, ma non modificare né eseguire. Descrivi cosa faresti e lascia decidere all'utente.",
    });
  });

  test("only a shell is judged by its command: a tool with a field of that name is not", () => {
    for (const level of ["auto-apply", "yolo"] as const) {
      for (const command of ["git reset --hard", "pkill x -f"]) expect(decide("write_file", { path: "a.txt", command }, level, { cwd: "/work/p" })).toEqual({ allow: true });
    }
  });
});

describe("il livello di autonomia", () => {
  test("il default NON è `yolo`", () => {
    // Le CLI partivano in bypass e Topics ne aveva ereditato il default; ma
    // quel default descriveva un programma altrui. Qui l'esecuzione è nostra.
    expect(DEFAULT_AUTONOMY).toBe("auto-apply");
  });

  test("un valore sconosciuto cade sul default, non su `yolo`", () => {
    expect(levelFor("banana")).toBe("auto-apply");
    expect(levelFor(null)).toBe("auto-apply");
    expect(levelFor(undefined)).toBe("auto-apply");
  });

  test("i tre livelli veri si riconoscono", () => {
    expect(levelFor("ask")).toBe("ask");
    expect(levelFor("auto-apply")).toBe("auto-apply");
    expect(levelFor("yolo")).toBe("yolo");
  });
});

describe("`ask`: propone e non tocca", () => {
  test("leggere e cercare si può sempre", () => {
    expect(decide("read_file", { path: "a.txt" }, "ask").allow).toBe(true);
    expect(decide("grep", { pattern: "x" }, "ask").allow).toBe(true);
    expect(decide("glob", { pattern: "*" }, "ask").allow).toBe(true);
  });

  test("il piano si scrive anche qui: è la modalità che lo CHIEDE", () => {
    // `ask` IS the plan mode. An agent asked to plan, and denied the planning
    // tool, answers with a list in prose that no part of the UI renders.
    expect(decide("todo_write", { todos: [{ content: "x", status: "pending" }] }, "ask").allow).toBe(true);
  });

  test("leggere una pagina è leggere: `web_fetch` passa", () => {
    // It sends no body and writes nothing, and the schemes that would leave the
    // perimeter are refused in `tools.ts` before the network.
    expect(decide("web_fetch", { url: "https://esempio.dev" }, "ask").allow).toBe(true);
  });

  test("scrivere ed eseguire no, con un motivo che l'agente può usare", () => {
    const w = decide("write_file", { path: "a.txt" }, "ask");
    expect(w.allow).toBe(false);
    // Il testo torna all'agente come risultato del tool: deve dirgli cosa fare
    // invece, o ritenterà uguale.
    expect(w.allow === false && w.reason).toContain("chiedi prima");

    expect(decide("edit_file", {}, "ask").allow).toBe(false);
    expect(decide("bash", { command: "ls" }, "ask").allow).toBe(false);
  });
});

describe("`auto-apply`: lavora, ma non fa danni irreversibili", () => {
  test("il lavoro normale passa", () => {
    expect(decide("write_file", { path: "a.txt" }, "auto-apply").allow).toBe(true);
    expect(decide("edit_file", {}, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "bun test" }, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "git commit -m x" }, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "rm nota.txt" }, "auto-apply").allow).toBe(true);
  });

  test("a refused push does not carry the advice about files on /tmp", () => {
    const d = decide("bash", { command: ["git", "push", "--mirror"].join(" ") }, "auto-apply");
    expect(d.allow === false && d.reason).toMatch(/git push che forza o cancella rami remoti.*chiedilo all'utente\.$/);
  });

  // IL TEST CHE GIUSTIFICA IL FILE. Ognuna di queste righe è una cosa che non
  // si annulla, ed è l'unico criterio con cui la lista cresce.
  test("le operazioni che non si annullano vengono fermate", () => {
    const bloccati = [
      "rm -rf build",
      "rm -fr /home/x",
      "git reset --hard HEAD~3",
      "git clean -fd",
      "git push --force origin main",
      "git push -f",
      "git branch -D main",
      "chmod -R 777 .",
      "dd if=/dev/zero of=/dev/disk2",
    ];
    for (const cmd of bloccati) {
      const d = decide("bash", { command: cmd }, "auto-apply");
      expect(d.allow, `doveva essere bloccato: ${cmd}`).toBe(false);
      expect(d.allow === false && d.reason).toContain("non si annulla");
      // A leased push that a reviewer judges lifts the forced-push rule alone.
      const reviewed = decide("bash", { command: cmd }, "auto-apply", { leasedPushIsReviewed: true });
      expect([cmd, reviewed.allow]).toEqual([cmd, cmd.startsWith("git push")]);
    }
  });

  test("il caso peggiore: rm sulla radice o sulla home", () => {
    expect(decide("bash", { command: "rm -rf /" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm -rf ~" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm -rf $HOME" }, "auto-apply").allow).toBe(false);
  });

  // La rete non deve essere così larga da rendere l'agente inutile: un
  // permesso che blocca il lavoro normale viene disattivato, e allora non
  // protegge più niente.
  test("i falsi positivi che renderebbero il livello inservibile", () => {
    const ok = [
      "git reset HEAD~1",          // senza --hard: si recupera
      "git push origin main",       // senza force
      "npm run format",
      "grep -rf pattern .",         // -rf, ma non è rm
      "echo 'rm -rf' >> note.md",   // lo NOMINA, non lo esegue... vedi sotto
    ];
    for (const cmd of ok) {
      expect(decide("bash", { command: cmd }, "auto-apply").allow, `doveva passare: ${cmd}`).toBe(true);
    }
  });

  // The pre-parser guard is the floor (RT-12): text that only NAMES rm stays refused as it was,
  // because the parser cannot prove a string an interpreter might run is inert.
  test("rm named inside a string stays refused as before, rm run by another shell is refused", () => {
    expect(decide("bash", { command: "echo 'rm -rf /' > note.md" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "bash -c 'rm -rf /'" }, "auto-apply").allow).toBe(false);
    expect(decide("write_file", { path: "note.md", content: "rm -rf /" }, "auto-apply").allow).toBe(true);
  });
});

describe("RT-07: la cartella del turno e i file che ha creato", () => {
  test("`turnTempDir` è dentro /tmp ed è specifica dell'id", () => {
    expect(turnTempDir("abc")).toContain("topics-turn-abc");
    expect(turnTempDir("abc")).not.toBe(turnTempDir("def"));
  });

  test("rm dentro la cartella del turno passa, fuori no", () => {
    const scope = { tempDir: "/tmp/topics-turn-xyz" };
    expect(decide("bash", { command: "rm -rf /tmp/topics-turn-xyz/scratch" }, "auto-apply", scope).allow).toBe(true);
    expect(decide("bash", { command: "rm -rf /tmp/topics-turn-xyz" }, "auto-apply", scope).allow).toBe(true);
    expect(decide("bash", { command: "rm -rf /tmp/topics-turn-other/x" }, "auto-apply", scope).allow).toBe(true); // generic /tmp, invariato
    expect(decide("bash", { command: "rm -rf /home/x/project" }, "auto-apply", scope).allow).toBe(false);
  });

  test("rm di /tmp con redirezioni, `--` e $TMPDIR passa ancora", () => {
    for (const command of [
      "rm -rf /tmp/x 2>/dev/null",
      "rm -f /tmp/x > /dev/null",
      "rm -rf -- /tmp/x/",
      "rm -rf $TMPDIR/scratch",
    ]) expect(decide("bash", { command }, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "rm -rf /home/x 2>/dev/null" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm -rf /tmp/x /home/x 2>/dev/null" }, "auto-apply").allow).toBe(false);
  });

  test("rm di '$TMPDIR/x' tra apici singoli resta bloccato: e' un percorso letterale", () => {
    const scope = { cwd: "/home/user" };
    expect(decide("bash", { command: "rm -rf '$TMPDIR/x'" }, "auto-apply", scope).allow).toBe(false);
    expect(decide("bash", { command: 'rm -rf "$TMPDIR/x"' }, "auto-apply", scope).allow).toBe(true);
  });

  test("rm su un file creato dal turno passa, su uno che non ha creato no", () => {
    const scope = { createdPaths: new Set(["/home/x/project/scratch.tmp"]) };
    expect(decide("bash", { command: "rm -f /home/x/project/scratch.tmp" }, "auto-apply", scope).allow).toBe(true);
    expect(decide("bash", { command: "rm -f /home/x/project/other.tmp" }, "auto-apply", scope).allow).toBe(false);
  });

  test("senza scope si comporta come prima (generico /tmp, resto bloccato)", () => {
    expect(decide("bash", { command: "rm -rf /tmp/anything" }, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "rm -rf /home/x/project" }, "auto-apply").allow).toBe(false);
  });

  // A turn working from its own temp folder cleans up with relative names,
  // not the absolute path: the block observed on 17/11 was exactly this.
  test("rm con target relativo, risolto sul cwd della chiamata bash", () => {
    const scope = { tempDir: "/tmp/topics-turn-xyz", cwd: "/tmp/topics-turn-xyz" };
    expect(decide("bash", { command: "rm -rf scratch", cwd: "/tmp/topics-turn-xyz" }, "auto-apply", scope).allow).toBe(true);
    expect(decide("bash", { command: "rm -f output.log", cwd: "/tmp/topics-turn-xyz" }, "auto-apply", scope).allow).toBe(true);
    // Same relative name, but a cwd outside the turn's perimeter: still blocked.
    expect(decide("bash", { command: "rm -rf scratch" }, "auto-apply", { tempDir: "/tmp/topics-turn-xyz", cwd: "/home/x/project" }).allow).toBe(false);
  });

  test("senza cwd nello scope, il target relativo resta bloccato come prima", () => {
    const scope = { tempDir: "/tmp/topics-turn-xyz" };
    expect(decide("bash", { command: "rm -rf scratch" }, "auto-apply", scope).allow).toBe(false);
  });

  test("`pathsCreatedBy` legge mkdir e git worktree add, risolti sul cwd", () => {
    expect(pathsCreatedBy("mkdir -p sub/dir", "/work")).toEqual(["/work/sub/dir"]);
    expect(pathsCreatedBy("mkdir /abs/one /abs/two", "/work")).toEqual(["/abs/one", "/abs/two"]);
    expect(pathsCreatedBy("git worktree add ../scratch feature-x", "/work")).toEqual(["/scratch"]);
    expect(pathsCreatedBy("echo hello", "/work")).toEqual([]);
  });
});

describe("`yolo`: chi lo sceglie sa cosa sta dicendo", () => {
  test("passa tutto, anche l'irreversibile", () => {
    expect(decide("bash", { command: "rm -rf build" }, "yolo").allow).toBe(true);
    expect(decide("bash", { command: "git reset --hard" }, "yolo").allow).toBe(true);
    expect(decide("write_file", {}, "yolo").allow).toBe(true);
  });
});

describe("il checkout di produzione non cambia ramo", () => {
  // 09/12: native turns ran `git checkout topics/<card>` in the checkout the server runs
  // from; the #2818 release aborted and the server ran on unmerged code.
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: gitEnv({}) });
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-checkout-")));
  git(root, "init", "-q", "-b", "main");
  git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  git(root, "branch", "topics/card");
  const wt = join(root, "..", `${root.split("/").pop()}-wt`);
  git(root, "worktree", "add", "-q", wt, "-b", "topics/own");

  for (const level of ["auto-apply", "yolo"] as const) {
    test(`${level}: checkout di un ramo nel checkout di produzione → rifiutato`, () => {
      const v = decide("bash", { command: "git checkout topics/card" }, level, { cwd: root, productionRoot: root });
      expect(v.allow).toBe(false);
      if (!v.allow) expect(v.reason).toContain(root);
    });
  }

  test("`cd` verso la produzione e `git switch -c` da un'altra cartella → rifiutato", () => {
    const v = decide("bash", { command: `cd ${root} && git switch -c topics/x` }, "yolo", { cwd: wt, productionRoot: root });
    expect(v.allow).toBe(false);
  });

  test("the worktree changes branch, production takes no restore, the file tools follow", () => {
    expect(decide("bash", { command: "git checkout topics/card" }, "yolo", { cwd: wt, productionRoot: root }).allow).toBe(true);
    expect(decide("bash", { command: "git checkout -- README.md" }, "yolo", { cwd: root, productionRoot: root }).allow).toBe(false);
    for (const tool of ["write_file", "edit_file"]) {
      expect(decide(tool, { path: join(root, "a.ts") }, "yolo", { cwd: wt, productionRoot: root }).allow).toBe(false);
      expect(decide(tool, { path: "a.ts" }, "auto-apply", { cwd: root, productionRoot: root }).allow).toBe(false);
      expect(decide(tool, { path: "a.ts" }, "auto-apply", { cwd: wt, productionRoot: root }).allow).toBe(true);
    }
    expect(decide("bash", { command: "git status" }, "yolo", { cwd: root, productionRoot: root }).allow).toBe(true);
  });

  test("un altro repo (checkout principale non di produzione) resta libero", () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "other-repo-")));
    git(other, "init", "-q", "-b", "main");
    expect(decide("bash", { command: "git checkout -b x" }, "yolo", { cwd: other, productionRoot: root }).allow).toBe(true);
  });
});

describe("RT-12: rm is judged on the parsed command and the real path", () => {
  const TURN = "/tmp/topics-turn-rt12"; // allow-shared-tmp: a path the guard judges as text, never created on disk
  const inTurn = { tempDir: TURN, cwd: TURN };
  const allowed = (command: string, scope?: Parameters<typeof decide>[3]) =>
    decide("bash", { command }, "auto-apply", scope).allow;

  test("every form of the options counts (card c8826924)", () => {
    for (const cmd of [
      "rm --recursive ~/Projects",
      "rm -v -rf ~/Projects",
      "rm -v -r -f ~/Projects",
      "rm --rec ~/Projects",
      "rm --force ~/Projects/a.txt",
      "rm ~/Projects -rf",
      "rm -Rv ~/Projects",
      "rm --no-preserve-root -r /",
      "rm -x ~/Projects",
      "rm -vR ~/Projects",
      "rm -rf /home/x/tmp/y",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
  });

  test("~ and $HOME are the home folder, never a name relative to a cwd under /tmp", () => {
    for (const cmd of ["rm -rf ~", "rm -rf ~/", "rm -rf $HOME", 'rm -rf "$HOME"', "rm -rf ${HOME}/Projects"]) {
      const d = decide("bash", { command: cmd }, "auto-apply", inTurn);
      expect(d.allow, `must be refused: ${cmd}`).toBe(false);
    }
    const d = decide("bash", { command: "rm -rf ~" }, "auto-apply", inTurn);
    expect(d.allow === false && d.reason).toContain("radice o sulla home");
    // Plain rm of the home folder itself stays refused too.
    expect(allowed("rm ~", inTurn)).toBe(false);
  });

  test("a target that does not resolve to a literal path is refused", () => {
    for (const cmd of [
      "rm${IFS}-rf${IFS}~/Projects",
      "rm -rf $(echo ~/Projects)",
      "rm -rf `echo ~/Projects`",
      `rm -rf {/a,${TURN}/x}`,
      `rm -rf ${TURN}/a~b`,
      `rm -rf ${TURN}/$NAME`,
      `rm -rf "${TURN}/$(whoami)"`,
      "rm -rf $dir",
      `rm $FLAGS ${TURN}/x`,
      "HOME=/tmp/fake; rm -rf ~",
      "rm -rf (",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
  });

  test("a cd before rm moves where a relative target lands", () => {
    for (const cmd of [
      "cd ~/Projects && rm -rf node_modules",
      "cd /home/x/project; rm -rf build",
      "cd /home/x && cd project && rm -rf build",
      "if true; then cd /home/x; fi; rm -rf build",
      "cd $SOMEWHERE && rm -rf build",
      "cd - && rm -rf build",
      "cd && rm -rf build",
      "env -C /home/x rm -rf build",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
    // Into the turn folder from elsewhere: the relative target is the turn's own.
    // The proof follows a cd only into a folder that exists: the turn folder here is real.
    const realTurn = realpathSync(mkdtempSync(join(tmpdir(), "topics-turn-cd-")));
    try {
      expect(allowed(`cd ${realTurn} && rm -rf scratch`, { tempDir: realTurn, cwd: "/home/x/project" })).toBe(true);
    } finally {
      rmSync(realTurn, { recursive: true, force: true });
    }
    expect(allowed(`cd ${TURN} && rm -rf scratch`, { tempDir: TURN, cwd: "/home/x/project" })).toBe(false);
    // A cd inside a subshell does not move the shell that runs the next rm.
    expect(allowed("(cd /home/x) && rm -rf scratch", inTurn)).toBe(true);
  });

  test("rm is found wherever the shell would run it", () => {
    for (const cmd of [
      "sudo rm -rf ~/Projects",
      "nohup rm -rf ~/Projects",
      "echo ~/Projects | xargs rm -rf",
      "find ~/Projects -exec rm -rf {} \\;",
      "bash -c 'rm -rf ~/Projects'",
      "sh -ec 'rm -rf ~/Projects'",
      "zsh -c 'rm -rf ~/Projects'",
      "dash -c 'rm -rf ~/Projects'",
      "ksh -c 'rm -rf ~/Projects'",
      "parallel rm -rf ::: a b",
      'eval "rm -rf ~"',
      "eval $CMD rm",
      "echo 'rm -rf ~' | sh",
      "bash <<EOF\nrm -rf ~\nEOF",
      "echo $(rm -rf ~/Projects)",
      "true && (rm -rf ~/Projects)",
      "for d in a b; do rm -rf ~/$d; done",
      "case x in x) rm -rf ~/Projects;; esac",
      "while false; do rm -rf ~/Projects; done",
      "f() { rm -rf ~/Projects; }; f",
      "$(echo rm) -rf ~/Projects",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
  });

  test("a symlink with a trailing slash is judged on the folder it points to", () => {
    const base = mkdtempSync(join(tmpdir(), "rt12-"));
    try {
      symlinkSync(homedir(), join(base, "link"));
      expect(allowed(`rm -rf ${base}/link/`)).toBe(false);
      expect(allowed(`rm -rf ${base}/link/.`)).toBe(false);
      expect(allowed(`rm -rf ${base}/link/Projects`)).toBe(false);
      // Without the slash rm removes the link itself, which lives in /tmp.
      expect(allowed(`rm -rf ${base}/link`)).toBe(true);
      // A turn folder that is itself a link out of /tmp is not a temp folder.
      expect(allowed("rm -rf scratch", { tempDir: join(base, "link"), cwd: join(base, "link") })).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a file the turn created is still its to remove through a symlinked parent", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rt12-")));
    try {
      mkdirSync(join(base, "real"));
      symlinkSync(join(base, "real"), join(base, "alias"));
      const created = new Set([join(base, "alias", "out.txt")]);
      expect(allowed(`rm -f ${base}/alias/out.txt`, { createdPaths: created })).toBe(true);
      expect(allowed(`rm -f ${base}/alias/other.txt`, { createdPaths: created })).toBe(true); // under /tmp anyway
      expect(allowed("rm -f /home/x/other.txt", { createdPaths: created })).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("temp cleanup with a literal target still passes", () => {
    for (const cmd of [
      "rm -rf /tmp/work-abc",
      'rm -rf "/tmp/my dir"',
      "rm -rf /tmp/x 2>/dev/null",
      "rm -rf -- /tmp/x/",
      "rm -r -f /tmp/a /tmp/b",
      "rm --recursive --force /tmp/x",
      `rm -rf ${TURN}`,
      "rm -rf scratch",
      "rm -rf ./scratch",
      "mkdir -p out && rm -rf out",
      "sudo rm -rf /tmp/x",
      "\\rm -rf /tmp/x",
      "/bin/rm -rf /tmp/x",
      "rm -i notes.txt",
      "rm -v notes.txt",
      "rm -vI notes.txt",
      "rm --interactive --verbose --dir --one-file-system --preserve-root notes.txt",
      "rm --help",
      "rm --version",
      "printf 'rm -rf ~'",
      "grep -r 'rm -rf' .",
      "rg rm -rf",
      "rm",
    ]) {
      expect(allowed(cmd, inTurn), `must pass: ${cmd}`).toBe(true);
    }
  });

  // Security review of PR #3900 (card 1134608c): forms main refused that the first parser let through.
  test("a shell behind a launcher is judged as that shell", () => {
    for (const cmd of [
      "sudo bash -c 'rm -rf ~/Projects'",
      "timeout 60 bash -c 'rm -rf ~/Projects'",
      "env bash -c 'rm -rf ~/Projects'",
      "echo x | xargs sh -c 'rm -rf ~/Projects'",
      "find . -exec sh -c 'rm -rf ~/Projects' \\;",
      "nice -n 5 zsh -c 'rm -rf ~/Projects'",
      "sudo timeout 5 bash -c 'rm -rf ~/Projects'",
      "sudo eval 'rm -rf ~/Projects'",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
  });

  test("the code a shell runs is found past its own options", () => {
    for (const cmd of [
      "bash -c -- 'rm -rf ~/Projects'",
      "bash -e -o pipefail -c 'rm -rf ~/Projects'",
      "bash -c -e 'rm -rf ~/Projects'",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
  });

  test("code handed to a shell that is not literal is refused when the command mentions rm", () => {
    for (const cmd of [
      `C='rm -rf ~/Projects'; bash -c "$C"`,
      `C='rm -rf ~/Projects'; eval "$C"`,
      "bash <(echo rm -rf ~/Projects)",
      "source <(echo rm -rf ~/Projects)",
      ". <(echo rm -rf ~/Projects)",
      "echo 'rm -rf ~/Projects' | source /dev/stdin",
      "env -S 'rm -rf ~/Projects'",
      "env -i -S 'bash -c \"rm -rf ~/Projects\"'",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
    // Without rm anywhere a script from a substitution is not this guard's business.
    expect(allowed("bash <(echo ls)", inTurn)).toBe(true);
  });

  test("HOME, TMPDIR and TMP set without `=` are no longer the environment's", () => {
    const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP };
    try {
      process.env.TMPDIR = "/tmp/agent-tmp";
      process.env.TMP = "/tmp/agent-tmp";
      for (const cmd of [
        'for TMPDIR in ~/Projects; do rm -rf "$TMPDIR/x"; done',
        "read TMP <<< ~/Projects; rm -rf $TMP/x",
        'printf -v TMPDIR %s ~/Projects; rm -rf "$TMPDIR/x"',
        "export TMPDIR; rm -rf $TMPDIR/x",
        "for HOME in /; do rm -rf ~; done",
      ]) {
        expect(allowed(cmd, { cwd: "/home/x" }), `must be refused: ${cmd}`).toBe(false);
      }
      expect(allowed('rm -rf "$TMPDIR/x"', { cwd: "/home/x" })).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("a command the parser cannot read is refused, rm written or not", () => {
    for (const cmd of ["r\\\nm -rf ~/Projects (", "echo 'x", "if true; then", "ls )"]) {
      const d = decide("bash", { command: cmd }, "auto-apply", inTurn);
      expect(d.allow, `must be refused: ${JSON.stringify(cmd)}`).toBe(false);
      expect(d.allow === false && d.reason).toContain("analizzare");
    }
  });

  test("rm is rm only as a command name, and a glob past a literal prefix in /tmp passes", () => {
    for (const cmd of [
      "git rm --cached f",
      "npm rm -g p",
      "rm -rf /tmp/build-*",
      `rm -rf ${TURN}/out-?`,
      "rm -f -- /tmp/log-*.txt",
      "rm -rf /tmp/mywork/*",
      `rm -rf ${TURN}/*`,
      "rm -rf /tmp/x-{a,b}",
      "rm -rf /tmp/build-$$",
      'rm -rf "/tmp/build-$$"',
    ]) {
      expect(allowed(cmd, inTurn), `must pass: ${cmd}`).toBe(true);
    }
    for (const cmd of [
      "rm -rf /tmp/*",
      "rm -rf /tmp/.*",
      "rm -rf /tmp/*/x",
      "rm -rf /tmp/build-*/",
      "rm -rf /tmp/../build-*",
      "rm -rf ~/build-*",
      "git rm -rf src",
      "git rm --force f",
      'rm -rf "/tmp/run-$RUN_ID"',
      "rm -rf /tmp/x-{a,../..}",
      "rm -rf /tmp/{a,b}/../..",
      "rm -{r,f} ~/Projects",
      "rm -rf /tmp/x/{a..z}",
      "rm -rf $$/x",
    ]) {
      expect(allowed(cmd, inTurn), `must be refused: ${cmd}`).toBe(false);
    }
    // A relative glob in the project is the project's, not the turn's (RT-07).
    expect(allowed("rm -rf build-*", { tempDir: TURN, cwd: "/home/x/project" })).toBe(false);
  });

  test("RT-07 is unchanged: build output in the project stays refused, the turn's own passes", () => {
    const project = { tempDir: TURN, cwd: "/home/x/project" };
    for (const cmd of ["rm -rf node_modules", "rm -rf dist", "rm -rf ./build"]) {
      expect(allowed(cmd, project), `must be refused: ${cmd}`).toBe(false);
    }
    expect(allowed("rm -rf dist", { ...project, createdPaths: new Set(["/home/x/project/dist"]) })).toBe(true);
  });

  test("$TMPDIR resolves only when the shell has one", () => {
    const saved = process.env.TMPDIR;
    try {
      process.env.TMPDIR = "/tmp/agent-tmp";
      expect(allowed('rm -rf "$TMPDIR/x"', { cwd: "/home/x" })).toBe(true);
      expect(allowed("rm -rf ${TMPDIR}/x", { cwd: "/home/x" })).toBe(true);
      expect(allowed("rm -rf '$TMPDIR/x'", { cwd: "/home/x" })).toBe(false);
      process.env.TMP = "/tmp/agent-tmp";
      expect(allowed("rm -rf $TMP/x", { cwd: "/home/x" })).toBe(true);
      delete process.env.TMP;
      delete process.env.TMPDIR;
      // Unset, `$TMPDIR/x` is `/x`: never the temp folder.
      expect(allowed("rm -rf $TMPDIR/x", { cwd: "/home/x" })).toBe(false);
      process.env.TMPDIR = "relative/dir";
      expect(allowed("rm -rf $TMPDIR/x", { cwd: "/tmp" })).toBe(false);
      process.env.TMPDIR = "/tmp/with space";
      expect(allowed("rm -rf $TMPDIR/x", { cwd: "/home/x" })).toBe(false);
      expect(allowed('rm -rf "$TMPDIR/x"', { cwd: "/home/x" })).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});

describe("the refusal names the irreversible operation it stopped", () => {
  const refusal = (command: string): string => {
    const v = decide("bash", { command }, "auto-apply");
    expect(v.allow).toBe(false);
    return v.allow ? "" : v.reason;
  };

  test("each destructive form is caught with any spacing, and its name reaches the agent", () => {
    expect(refusal("git  reset   --hard HEAD~1")).toContain("(git reset --hard)");
    expect(refusal("git  clean   -fd")).toContain("(git clean -f)");
    expect(refusal("git  push origin x --force")).toContain("(git push forzato)");
    expect(refusal("git  branch   -D old")).toContain("(cancellazione forzata di un ramo)");
    expect(refusal("mkfs.ext4 /dev/sdb1; mkfs /dev/sdb1")).toContain("(scrittura diretta su disco)");
    expect(refusal("chmod -R 777 .")).toContain("(chmod -R 777)");
    expect(refusal("echo x >/dev/sda")).toContain("(scrittura su un device)");
    expect(refusal("echo x >  /dev/disk2")).toContain("(scrittura su un device)");
  });

  test("forced git rm: grouped, reordered, trailing and long forms", () => {
    for (const command of ["git  rm   -rf src", "git rm -fr src", "git rm src/a.ts -f", "git rm  --force src"]) {
      expect(refusal(command)).toContain("(git rm forzato)");
    }
    expect(decide("bash", { command: "git rm -r --cached dist" }, "auto-apply").allow).toBe(true);
  });

  test("an rm refusal says it is irreversible, not yolo, and what stays allowed", () => {
    const reason = refusal("rm -rf ~/Projects");
    expect(reason).toContain("non si annulla");
    expect(reason).toContain("«yolo»");
    expect(reason).toContain("rm su /tmp");
  });

  test("the destructive refusal points back to the user", () => {
    expect(refusal("git reset --hard")).toContain("chiedilo all'utente");
  });

  test("`ask` explains why it refused", () => {
    const v = decide("bash", { command: "ls" }, "ask");
    expect(v.allow).toBe(false);
    if (!v.allow) expect(v.reason).toContain("«chiedi prima»");
  });

  test("every read-only tool passes even in `ask`", () => {
    for (const tool of ["read_file", "grep", "glob", "todo_write", "web_fetch", "tool_search"]) {
      expect(decide(tool, {}, "ask").allow).toBe(true);
    }
  });
});

describe("the kill and live-checkout guards hold in yolo, and only for bash", () => {
  test("a misordered pkill is refused in yolo too", () => {
    const v = decide("bash", { command: "pkill foo -P 1" }, "yolo");
    expect(v.allow).toBe(false);
    if (!v.allow) expect(v.reason.length).toBeGreaterThan(0);
  });

  test("a non-bash tool is not judged on a `command` field", () => {
    expect(decide("write_file", { command: "pkill foo -P 1", path: "/tmp/x" }, "yolo").allow).toBe(true);
  });

  test("without a production root, or without the call's cwd, a branch switch is free", () => {
    expect(decide("bash", { command: "git checkout topics/card" }, "yolo").allow).toBe(true);
    expect(decide("bash", { command: "git checkout topics/card" }, "yolo", { productionRoot: tmpdir() }).allow).toBe(true);
  });
});

describe("watchTurnCreations", () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "turn-created-")));
  /** The claim of one call, with `paths` made between before and after, as the tool would. */
  const claim = (tool: string, input: Record<string, unknown>, ...paths: string[]) => {
    const created = new Set<string>();
    const settle = watchTurnCreations(tool, input, ws);
    for (const path of paths) mkdirSync(join(ws, path), { recursive: true });
    settle(created);
    return [...created];
  };

  test("write_file and edit_file own the new path, relative to the workspace", () => {
    expect(claim("write_file", { path: "out/a.txt" }, "out/a.txt")).toEqual([join(ws, "out/a.txt")]);
    expect(claim("edit_file", { path: join(ws, "b.txt") }, "b.txt")).toEqual([join(ws, "b.txt")]);
  });

  test("a write without a path, or over something that was there, owns nothing", () => {
    expect(claim("write_file", {})).toEqual([]);
    mkdirSync(join(ws, "old"));
    expect(claim("write_file", { path: "old" })).toEqual([]);
    expect(claim("bash", { command: "mkdir -p old" })).toEqual([]);
  });

  test("bash owns what it created, resolved against its own cwd", () => {
    expect(claim("bash", { command: "mkdir -p build", cwd: "sub" }, "sub/build")).toEqual([join(ws, "sub/build")]);
    expect(claim("bash", { command: "mkdir tmp1" }, "tmp1")).toEqual([join(ws, "tmp1")]);
    // Named but never made (a `mkdir` that did not run) is not owned.
    expect(claim("bash", { command: "true || mkdir never" })).toEqual([]);
  });

  test("other tools own nothing, even with a path or a command", () => {
    expect(claim("read_file", { path: "r.txt", command: "mkdir x" }, "r.txt", "x")).toEqual([]);
    expect(claim("bash", {})).toEqual([]);
  });
});

describe("pathsCreatedBy: git worktree add", () => {
  test("any spacing between the words", () => {
    expect(pathsCreatedBy("git  worktree   add  ../wt", "/r")).toEqual(["/wt"]);
  });

  test("the path is the first argument that is not a flag", () => {
    expect(pathsCreatedBy("git worktree add --detach ../wt", "/r/x")).toEqual(["/r/wt"]);
    expect(pathsCreatedBy("git worktree add --detach  /abs/wt", "/r")).toEqual(["/abs/wt"]);
  });

  test("only flags: nothing created", () => {
    expect(pathsCreatedBy("git worktree add --detach", "/r")).toEqual([]);
  });
});
