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
import { decide, levelFor, DEFAULT_AUTONOMY, turnTempDir, pathsCreatedBy } from "./permissions";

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

describe("destructive patterns: exact label and whitespace tolerance", () => {
  const cases: Array<[string, string]> = [
    ["git  reset  --hard", "git reset --hard"],
    ["git reset --hard", "git reset --hard"],
    ["git  clean  -xf", "git clean -f"],
    ["git clean -f", "git clean -f"],
    ["git push origin x --force", "git push forzato"],
    ["git  push  -f", "git push forzato"],
    ["git  branch  -D  x", "cancellazione forzata di un ramo"],
    ["mkfs /dev/x", "scrittura diretta su disco"],
    ["chmod  -R  777 .", "chmod -R 777"],
    ["echo x > /dev/sda", "scrittura su un device"],
    ["echo x >/dev/disk1", "scrittura su un device"],
  ];
  for (const [command, label] of cases) {
    test(`blocks \`${command}\` naming «${label}»`, () => {
      const d = decide("bash", { command }, "auto-apply");
      expect(d.allow).toBe(false);
      expect(d.allow === false && d.reason).toContain(`(${label})`);
    });
  }

  test("a harmless neighbour of each pattern passes", () => {
    for (const command of ["git reset --soft HEAD", "git clean -n", "git push origin x", "git branch -d x", "chmod 644 a", "echo x > /dev/null", "echo x > out.txt"]) {
      expect(decide("bash", { command }, "auto-apply").allow, command).toBe(true);
    }
  });

  test("rm with extra spaces is still caught, and a root target needs its own token", () => {
    expect(decide("bash", { command: "rm  -rf  build" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm  -rf  /" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm  -f  ~" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm  -rf  $HOME" }, "auto-apply").allow).toBe(false);
    expect(decide("bash", { command: "rm -rf /tmp/x/" }, "auto-apply").allow).toBe(true);
    expect(decide("bash", { command: "rm -rf /tmp/x y" }, "auto-apply").allow).toBe(false);
  });

  test("worktree add targets are tracked whatever the spacing", () => {
    expect(pathsCreatedBy("git  worktree  add  /tmp/wt1 main", "/work")).toEqual(["/tmp/wt1"]);
    expect(pathsCreatedBy("git worktree add /tmp/wt2", "/work")).toEqual(["/tmp/wt2"]);
  });

  test("levelFor maps each real level to itself and the empty string to the default", () => {
    expect(levelFor("")).toBe("auto-apply");
    expect(levelFor("auto-apply")).toBe("auto-apply");
    expect(levelFor("ask")).toBe("ask");
  });
});
