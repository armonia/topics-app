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
 */
import { describe, expect, test } from "bun:test";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { decide, levelFor, DEFAULT_AUTONOMY, turnTempDir, pathsCreatedBy, recordTurnCreatedPaths, shellTokens } from "./permissions";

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

  // IL TEST CHE GIUSTIFICA IL FILE. Ognuna di queste righe è una cosa che non
  // si annulla, ed è l'unico criterio con cui la lista cresce.
  test("le operazioni che non si annullano vengono fermate", () => {
    const bloccati: [string, string][] = [
      ["rm -rf build", "rm ricorsivo o forzato"],
      ["rm -fr /home/x", "rm ricorsivo o forzato"],
      ["git reset --hard HEAD~3", "git reset --hard"],
      ["git clean -fd", "git clean -f"],
      ["git push --force origin main", "git push forzato"],
      ["git push -f", "git push forzato"],
      ["git branch -D main", "cancellazione forzata di un ramo"],
      ["chmod -R 777 .", "chmod -R 777"],
      ["dd if=/dev/zero of=/dev/disk2", "scrittura diretta su disco"],
      ["mkfs /dev/x", "scrittura diretta su disco"],
      ["cat x > /dev/sda", "scrittura su un device"],
    ];
    for (const [cmd, what] of bloccati) {
      const d = decide("bash", { command: cmd }, "auto-apply");
      expect(d.allow, `doveva essere bloccato: ${cmd}`).toBe(false);
      expect(d.allow === false && d.reason).toContain("non si annulla");
      expect(d.allow === false && d.reason).toContain(`(${what})`);
    }
    // The spellings that must NOT trip those patterns.
    for (const cmd of ["git reset --soft HEAD", "git clean -n", "git branch -d x", "chmod -R 755 .", "echo dd", "cat x > /dev/null"]) {
      expect(decide("bash", { command: cmd }, "auto-apply").allow, `doveva passare: ${cmd}`).toBe(true);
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
    for (const cmd of ok.slice(0, 4)) {
      expect(decide("bash", { command: cmd }, "auto-apply").allow, `doveva passare: ${cmd}`).toBe(true);
    }
  });

  /**
   * Un limite VERO, scritto invece che nascosto: il filtro guarda il testo del
   * comando, quindi un `echo 'rm -rf /'` in un file viene bloccato pur essendo
   * innocuo. È il verso giusto in cui sbagliare (si nega qualcosa di innocuo
   * invece di permettere qualcosa di distruttivo) e chi ha davvero bisogno di
   * scrivere quella stringa usa `write_file`, che non passa da qui.
   */
  test("il filtro è sul TESTO: un falso positivo è possibile, e va saputo", () => {
    expect(decide("bash", { command: "echo 'rm -rf /' > note.md" }, "auto-apply").allow).toBe(false);
    // La via d'uscita esiste ed è ovvia.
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

  test("rm di /tmp con redirezioni e `--` passa ancora", () => {
    for (const command of [
      "rm -rf /tmp/x 2>/dev/null",
      "rm -f /tmp/x > /dev/null",
      "rm -rf -- /tmp/x/",
    ]) expect(decide("bash", { command }, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "rm -rf /home/x 2>/dev/null" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm -rf /tmp/x /home/x 2>/dev/null" }, "auto-apply").allow).toBe(false);
  });

  // Card 6c9f53f7: `$TMPDIR` is an expansion like any other. The agent's shell
  // inherits the server's environment, and with TMPDIR unset `$TMPDIR/x` is `/x`.
  test("rm di $TMPDIR è bloccato in ogni forma: con apici singoli è un percorso letterale relativo", () => {
    const scope = { cwd: "/home/user" };
    expect(decide("bash", { command: "rm -rf '$TMPDIR/x'" }, "auto-apply", scope).allow).toBe(false);
    expect(decide("bash", { command: 'rm -rf "$TMPDIR/x"' }, "auto-apply", scope).allow).toBe(false);
    expect(decide("bash", { command: "rm -rf $TMPDIR/scratch" }, "auto-apply", scope).allow).toBe(false);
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

/**
 * Card 6c9f53f7: the guard reads the command with a shell parser and resolves
 * every `rm` target to its real path. Each line below got through the old
 * regex-based check (17/12 review on main, and the review of #3814).
 */
describe("rm letto da un parser della shell, con i bersagli risolti sul percorso reale", () => {
  const home = realpathSync(homedir());
  const turn = "/tmp/topics-turn-guard";
  const blocked = (command: string, scope: Record<string, unknown> = {}) => {
    const d = decide("bash", { command }, "auto-apply", scope);
    expect(d.allow, `doveva essere bloccato: ${command}`).toBe(false);
    if (!d.allow) expect(d.reason).toContain("non si annulla");
  };
  const allowed = (command: string, scope: Record<string, unknown> = {}) =>
    expect(decide("bash", { command }, "auto-apply", scope).allow, `doveva passare: ${command}`).toBe(true);

  test("ogni forma delle opzioni di rm: corte, lunghe, raggruppate, separate, dopo i bersagli", () => {
    for (const command of [
      "rm --recursive ~/Projects",
      "rm -v -rf ~/Projects",
      "rm -r -f ~/Projects",
      "rm -R ~/Projects",
      "rm --force ~/Projects/x",
      "rm --rec ~/Projects",
      "rm --recursive=yes ~/Projects",
      "rm --no-preserve-root /home/x",
      "rm --frobnicate /home/x/file",
      "rm ~/Projects -rf",
      "rm -i -v -r /home/x/project",
    ]) blocked(command);
  });

  test("`~` e `$HOME` non sono percorsi relativi, nemmeno con la cartella di lavoro sotto /tmp", () => {
    const scope = { tempDir: turn, cwd: turn };
    for (const command of ["rm -rf ~", "rm -rf ~/", "rm -rf ~/Projects", "rm -rf $HOME", "rm -rf ${HOME}/Projects", 'rm -rf "$HOME"', "rm ~"]) {
      blocked(command, scope);
    }
    // A home folder that itself sits under /tmp is still the home folder.
    blocked(`rm -rf ${home}`, scope);
  });

  test("un'espansione che non si risolve in un letterale rende il bersaglio non sicuro", () => {
    const scope = { tempDir: turn, cwd: turn };
    for (const command of [
      "rm${IFS}-rf${IFS}~/Projects",
      "rm -rf${IFS}~/Projects",
      "rm -rf $(echo ~/Projects)",
      "rm -rf `echo ~/Projects`",
      "rm -rf /tmp/$(whoami)",
      "rm -rf $dir",
      "rm $FLAGS /tmp/x",
      "rm -rf /tmp/a~b",
      "rm -rf ~other/x",
      "rm -rf /tmp/build-*",
      "rm -rf /tmp/x?",
      "rm -rf /tmp/[ab]",
      `rm -rf {/a,${turn}/x}`,
      "rm -rf /tmp/{a,b}",
      "rm -rf $'/tmp/x'",
      "rm -rf '/tmp/x",
      "$RM -rf ~/Projects",
      '"$(which rm)" -rf ~/Projects',
      "find . -exec rm -rf {} +",
      "ls | xargs rm -rf",
    ]) blocked(command, scope);
  });

  test("le virgolette e le barre rovesciate non nascondono rm", () => {
    for (const command of ["r''m -rf ~/Projects", "\\rm -rf ~/Projects", '"rm" -rf ~/Projects', "/bin/rm -rf ~/Projects", "sudo rm -rf /home/x"]) {
      blocked(command);
    }
  });

  test("rm dentro una sostituzione, un sotto-comando o uno script passato a una shell", () => {
    const scope = { tempDir: turn, cwd: turn };
    for (const command of [
      "echo $(rm -rf ~/Projects)",
      "echo `rm -rf ~/Projects`",
      'echo "$(rm -rf ~/Projects)"',
      "echo ${x:-$(rm -rf ~/Projects)}",
      "cat <(rm -rf ~/Projects)",
      "echo x > $(rm -rf ~/Projects)",
      "bash -c 'rm -rf ~/Projects'",
      "sh -c 'cd ~ && rm -rf Projects'",
      "eval 'rm -rf ~/Projects'",
      "ssh host 'rm -rf build'",
      "ssh host rm -rf build",
      'bash -c "rm -rf $X"',
      "true && { rm -rf ~/Projects; }",
      "if true; then rm -rf ~/Projects; fi",
      "(rm -rf ~/Projects)",
      "cat <<EOF\n$(rm -rf ~/Projects)\nEOF",
    ]) blocked(command, scope);
  });

  test("`cd` sposta la cartella su cui si risolvono i bersagli relativi", () => {
    const inTurn = { tempDir: turn, cwd: turn };
    const inProject = { tempDir: turn, cwd: "/home/x/project" };
    blocked("cd ~/Projects/app && rm -rf node_modules", inTurn);
    blocked("cd /home/x/project && rm -rf node_modules", inTurn);
    blocked("cd && rm -rf Projects", inTurn);
    blocked("cd ~ && rm -rf Projects", inTurn);
    blocked("cd $DIR && rm -rf build", inTurn);
    blocked("cd - && rm -rf build", inTurn);
    blocked("cd .. && rm -rf build", inTurn);
    blocked("popd && rm -rf build", inTurn);
    // `cd` lands in the turn folder only when it succeeded: after `;` or `||`
    // the old folder is still possible, and a subshell, a pipe or `&` keep theirs.
    allowed(`cd ${turn}/sub && rm -rf build`, inProject);
    allowed(`cd -P -- ${turn} && rm -rf build`, inProject);
    allowed(`pushd ${turn} && rm -rf build`, inProject);
    blocked(`cd ${turn}; rm -rf build`, inProject);
    blocked(`cd ${turn} || rm -rf build`, inProject);
    blocked(`cd ${turn} && true || rm -rf build`, inProject);
    blocked(`(cd ${turn}) && rm -rf build`, inProject);
    blocked(`cd ${turn} | rm -rf build`, inProject);
    blocked(`cd ${turn} & rm -rf build`, inProject);
    blocked(`echo $(cd ${turn}) && rm -rf build`, inProject);
    allowed(`(cd ${turn} && rm -rf build)`, inProject);
    allowed(`cd ${turn} && ls; rm -rf ${turn}/x`, inProject);
  });

  test("un symlink si risolve: con la barra finale rm cancella la cartella puntata", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rm-guard-")));
    symlinkSync(home, join(base, "link"));
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "inner"));
    blocked(`rm -rf ${base}/link/`);
    blocked(`rm -rf ${base}/link/Projects`);
    blocked("rm -rf link/", { cwd: base });
    // Without the slash rm removes the link itself, which lives under /tmp.
    allowed(`rm -rf ${base}/link`);
    allowed(`rm -rf ${base}/inner/`);
    // The turn folder reached through a link is still the turn folder.
    allowed(`rm -rf ${base}/inner/x`, { tempDir: join(base, "real") });
  });

  test("restano permessi: /tmp con bersaglio letterale e la cartella del turno", () => {
    const scope = { tempDir: turn, cwd: turn };
    for (const command of [
      "rm -rf /tmp/x",
      "rm --recursive --force /tmp/x",
      "rm -v -rf /tmp/x",
      "rm -rf '/tmp/with space'",
      'rm -rf "/tmp/x"',
      "rm -rf /tmp/x 2>/dev/null",
      "rm -rf /tmp/x &>/dev/null",
      "rm -rf /tmp/x 2>&1",
      "rm -rf -- /tmp/x/",
      `rm -rf ${turn}`,
      "rm -rf scratch",
      "rm -rf ./scratch out.log",
      "rm -rf /tmp/x # cleanup ~",
      "rm -rf /tmp/a && rm -rf /tmp/b",
      "cat > /tmp/x/notes.md <<'EOF'\nrm -rf ~/Projects\nEOF",
      "mkdir -p /tmp/x && rm -rf \\\n  /tmp/x",
      "git status",
      "git rm cached.txt",
      "grep -r rm .",
    ]) allowed(command, scope);
  });

  test("i bersagli che non si possono possedere restano chiusi anche se sembrano temporanei", () => {
    for (const command of ["rm -rf /tmp", "rm -rf /tmp/", "rm -rf /tmp/../etc", "rm -rf /tmp/x/../../etc", "rm -rf /", "rm -rf //", "rm -rf /tmpfoo/x"]) {
      blocked(command);
    }
  });

  test("bersagli relativi senza cartella nota: rm semplice passa, ricorsivo no", () => {
    allowed("rm nota.txt");
    blocked("rm -rf build");
    blocked("rm -f build");
  });

  test("il motivo dice quale dei tre casi è", () => {
    const reason = (command: string, scope: Record<string, unknown> = {}) => {
      const d = decide("bash", { command }, "auto-apply", scope);
      return d.allow ? "" : d.reason;
    };
    expect(reason("rm -rf ~")).toContain("(rm sulla radice o sulla home)");
    expect(reason("rm /")).toContain("(rm sulla radice o sulla home)");
    expect(reason("rm -rf /home/x")).toContain("(rm ricorsivo o forzato)");
    expect(reason("rm -rf $X")).toContain("(rm con un argomento che non si risolve in un percorso letterale)");
    expect(reason("rm -rf `x`")).toContain("rm con un argomento che non si risolve");
    expect(reason("$RM -rf /tmp/x")).toContain("rm con un argomento che non si risolve");
    expect(reason("rm -rf /tmp/x")).toBe("");
  });

  test("solo -r, -R, -f e le opzioni lunghe che li significano rendono rm pericoloso", () => {
    const scope = { cwd: "/home/x/project" };
    for (const command of ["rm -v a", "rm -i a", "rm -d a", "rm --dir a", "rm --verbose a", "rm --interactive=never a", "rm --one-file-system a", "rm --preserve-root a", "rm --v a", "rm -- -rf", "rm - a"]) {
      allowed(command, scope);
    }
    for (const command of ["rm -R a", "rm -r a", "rm -f a", "rm -vf a", "rm --force a", "rm --f a", "rm --r a", "rm --no a", "rm --x a", "rm a -r", "rm a --force"]) {
      blocked(command, scope);
    }
  });

  test("il percorso del turno e i file creati si confrontano risolti", () => {
    blocked("rm -rf /tmpxy/a", { tempDir: "/tmpx" });
    allowed("rm -rf /tmpx/a", { tempDir: "/tmpx/" });
    allowed("rm -f out.log", { cwd: "/home/x/p", createdPaths: new Set(["/home/x/p/out.log"]) });
    blocked("rm -f out.log", { cwd: "/home/x/p", createdPaths: new Set(["/home/x/p/other.log"]) });
    blocked("rm -rf /tmpx", { tempDir: "/tmpx/a" });
  });

  test("un `cd` relativo segue la cartella, salvo CDPATH", () => {
    const scope = { tempDir: turn, cwd: turn };
    allowed("cd sub && rm -rf build", scope);
    allowed("cd ./sub/deeper && rm -rf build", scope);
    blocked("cd sub && rm -rf build", { tempDir: turn });
    blocked("cd sub && rm -rf build", { tempDir: turn, cwd: "/home/x" });
    const saved = process.env.CDPATH;
    process.env.CDPATH = "/home/x";
    try {
      blocked("cd sub && rm -rf build", scope);
      allowed(`cd ${turn}/sub && rm -rf build`, scope);
    } finally {
      if (saved === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = saved;
    }
  });

  test("HOME riassegnato nello script: `~` non vale più come casa nota", () => {
    blocked("HOME=/tmp/fake; rm -rf ~/x");
    blocked("export HOME=/tmp/fake && cd && rm -rf x");
    blocked("export HOME=/tmp/fake && cd ~ && rm -rf x");
  });

  test("senza comando, o con un comando senza rm, `bash` passa", () => {
    expect(decide("bash", {}, "auto-apply").allow).toBe(true);
    allowed("echo hi > out.txt");
    allowed("[ -f x ] && echo yes");
    allowed("X=1 Y=$(date) env");
  });
});

describe("`shellTokens`: le parole come le legge la shell", () => {
  const cases: [string, string[]][] = [
    ["a;;b", ["w:a", "op:;", "w:b"]],
    ["a;&b", ["w:a", "op:;", "w:b"]],
    ["a ;;& b", ["w:a", "op:;", "w:b"]],
    ["a > ", ["w:a", "rw:"]],
    ["a\t>\tf", ["w:a", "rw:f"]],
    ["cat <<-EOF\n\tx $(y)\n\tEOF\nz", ["w:cat", "rw:EOF", "[", "w:y", "]", "op:;", "w:z"]],
    ["cat <<EOF\n\tEOF\nEOF\nz", ["w:cat", "rw:EOF", "op:;", "w:z"]],
    ["cat <<EOF\nEOF", ["w:cat", "rw:EOF", "op:;"]],
    ["cat <<'E'\n$(x)\nE", ["w:cat", "rw:E", "op:;"]],
    ["cat <<\\E\n$(x)\nE", ["w:cat", "rw:E", "op:;"]],
    ["cat <<<$(x)", ["w:cat", "rx:$(x)", "[", "w:x", "]"]],
    ["a\\", ["w:a\\"]],
    ["a\\\nb", ["w:ab"]],
    ['echo "a\\$b\\`c\\"d\\\\e\\f\\\ng"', ["w:echo", "w:a$b`c\"d\\e\\fg"]],
    ['echo "x`y`"', ["w:echo", 'x:"x`y`"', "[", "w:y", "]"]],
    ['echo "$" "$/" $ $"loc" "$"x""', ["w:echo", "w:$", "w:$/", "w:$", 'x:$"loc"', "w:$x"]],
    ["echo `a \\$c \\\\ d \\e`", ["w:echo", "x:`a \\$c \\\\ d \\e`", "[", "w:a", "x:$c", "w: d", "w:e", "]"]],
    ["echo ${a:-'}'} ${b:-\"}\"} ${c:-\\}} ${d:-{x}}", [
      "w:echo", "x:${a:-'}'}", "[", "w:a:-}", "]", 'x:${b:-"}"}', "[", "w:b:-}", "]",
      "x:${c:-\\}}", "[", "w:c:-}", "]", "x:${d:-{x}}", "[", "x:d:-{x}", "]",
    ]],
    ["echo ${a", ["w:echo", "x:${a", "[", "w:a", "]"]],
    ["echo ${a:-'x}", ["w:echo", "x:${a:-'x}", "[", "x:a:-'x}", "]"]],
    ['echo ~ ~/a ~b a~ "~" ~"x" ~', ["w:echo", "w:/h", "w:/h/a", "x:~b", "x:a~", "w:~", 'x:~"x"', "w:/h"]],
    ["a|b a||b a|&b a&b a&&b a&>f", ["w:a", "op:|", "w:b", "w:a", "op:||", "w:b", "w:a", "op:|", "w:b", "w:a", "op:&", "w:b", "w:a", "op:&&", "w:b", "w:a", "rw:f"]],
    ["echo $'a\\'b' c", ["w:echo", "x:$'a\\'b'", "w:c"]],
    ["echo 'abc", ["w:echo", "x:'abc"]],
    ['echo "abc', ["w:echo", 'x:"abc']],
    ["echo $(a", ["w:echo", "x:$(a", "[", "w:a", "]"]],
    ["echo $((1+(2)))x", ["w:echo", "x:$((1+(2)))x", "[", "op:(", "w:1+", "op:(", "w:2", "op:)", "op:)", "]"]],
    ["(a) b", ["op:(", "w:a", "op:)", "w:b"]],
    ["a) b", ["w:a", "op:)", "w:b"]],
    ["[ -f x ] [a] a[ ] a[b", ["w:[", "w:-f", "w:x", "w:]", "x:[a]", "w:a[", "w:]", "w:a[b"]],
    ["{ a; } {a,b} x{ }", ["w:{", "w:a", "op:;", "w:}", "x:{a,b}", "x:x{", "w:}"]],
    ["echo <(a) >(b) <c", ["w:echo", "x:<(", "[", "w:a", "]", "x:>(", "[", "w:b", "]", "rw:c"]],
    ["2>&1 a 2>f >>g <h 10>i", ["rw:1", "w:a", "rw:f", "rw:g", "rw:h", "rw:i"]],
    ["a # c ~\nb#c", ["w:a", "op:;", "w:b#c"]],
    ["echo $1 $@ $? $_x ${x}", ["w:echo", "x:$1", "x:$@", "x:$?", "x:$_x", "x:${x}", "[", "w:x", "]"]],
    ["a\n", ["w:a", "op:;"]],
    ["echo `", ["w:echo", "x:`", "[", "]"]],
    ["a*b a?b", ["x:a*b", "x:a?b"]],
  ];
  for (const [command, expected] of cases) {
    test(JSON.stringify(command), () => expect(shellTokens(command)).toEqual(expected));
  }

  test("senza una casa nota `~` non è un letterale", () => {
    expect(shellTokens("echo ~ ~/a", null)).toEqual(["w:echo", "x:~", "x:~/a"]);
  });
});

describe("i percorsi che il turno possiede dopo un tool riuscito", () => {
  test("write_file ed edit_file, relativi al workspace o assoluti", () => {
    const created = new Set<string>();
    recordTurnCreatedPaths(created, "write_file", { path: "a/b.txt" }, "/w");
    recordTurnCreatedPaths(created, "edit_file", { path: "/abs/c.txt" }, "/w");
    recordTurnCreatedPaths(created, "write_file", {}, "/w");
    expect([...created]).toEqual(["/w/a/b.txt", "/abs/c.txt"]);
  });

  test("bash: mkdir e worktree add, sul cwd della chiamata", () => {
    const created = new Set<string>();
    recordTurnCreatedPaths(created, "bash", { command: "mkdir out" }, "/w");
    recordTurnCreatedPaths(created, "bash", { command: "mkdir x", cwd: "sub" }, "/w");
    recordTurnCreatedPaths(created, "bash", { command: "mkdir y", cwd: "/abs" }, "/w");
    recordTurnCreatedPaths(created, "bash", { command: "git worktree add /wt/a main" }, "/w");
    recordTurnCreatedPaths(created, "bash", {}, "/w");
    recordTurnCreatedPaths(created, "read_file", { path: "z" }, "/w");
    expect([...created]).toEqual(["/w/out", "/w/sub/x", "/abs/y", "/wt/a"]);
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

  test("nel proprio worktree il ramo si cambia, e in produzione si ripristinano i file", () => {
    expect(decide("bash", { command: "git checkout topics/card" }, "yolo", { cwd: wt, productionRoot: root }).allow).toBe(true);
    expect(decide("bash", { command: "git checkout -- README.md" }, "yolo", { cwd: root, productionRoot: root }).allow).toBe(true);
    expect(decide("bash", { command: "git status" }, "yolo", { cwd: root, productionRoot: root }).allow).toBe(true);
  });

  test("un altro repo (checkout principale non di produzione) resta libero", () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "other-repo-")));
    git(other, "init", "-q", "-b", "main");
    expect(decide("bash", { command: "git checkout -b x" }, "yolo", { cwd: other, productionRoot: root }).allow).toBe(true);
  });
});
