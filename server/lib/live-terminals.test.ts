/**
 * @covers LIVETERM-03
 */
import { describe, it, expect } from "bun:test";
import type { LiveTerminal } from "../../shared/live-terminals";
import {
  createLiveTerminals,
  defaultRunner,
  parseForeground,
  parseLsofCwd,
  parsePs,
  parseSessionOpeners,
  parseTerminalTabs,
  parseTmuxPanes,
  SendRefusedError,
  type Runner,
} from "./live-terminals";

describe("parseTmuxPanes", () => {
  it("una riga per pane, le righe storte si saltano", () => {
    const out = parseTmuxPanes(
      "%8\tsucla\t0\t0\t/dev/ttys005\t2.1.296\t/Users/a\tsucla\n" +
      "spazzatura\n" +
      "%10\thub\t1\t2\t/dev/ttys022\tnode\t/Users/a/hub\tnode\n",
    );
    expect(out.map((r) => [r.id, r.title, r.tty])).toEqual([
      ["tmux:%8", "sucla:0.0", "/dev/ttys005"],
      ["tmux:%10", "hub:1.2", "/dev/ttys022"],
    ]);
  });
});

describe("parseTerminalTabs", () => {
  it("tty e titolo; senza /dev/ non è una tab", () => {
    expect(parseTerminalTabs("/dev/ttys004\t✳ Lavoro\n\n/dev/ttys006\t\n")).toEqual([
      { tty: "/dev/ttys004", title: "✳ Lavoro" },
      { tty: "/dev/ttys006", title: "" },
    ]);
  });
});

describe("parseForeground", () => {
  it("il capo del gruppo in primo piano, non un figlio a caso", () => {
    const fg = parseForeground(parsePs(
      [
        "  101  2180 s004   101 login",
        "  102   101 s004   300 -zsh",
        "  300   102 s004   300 claude",
        "  301   300 s004   300 /opt/homebrew/bin/node",
        "  400     1 ??     400 launchd",
      ].join("\n"),
    ));
    expect(fg.get("/dev/ttys004")).toEqual({ pid: 300, command: "claude" });
    expect(fg.size).toBe(1);
  });

  it("una shell senza niente sopra è la shell", () => {
    expect(parseForeground(parsePs(" 102  101 s007  102 -zsh")).get("/dev/ttys007")?.command).toBe("zsh");
  });
});

describe("parseSessionOpeners", () => {
  it("chi ha aperto la sessione sul tty: il login di Terminal.app anche con un orfano dal pid più basso; senza login la radice, mai un figlio", () => {
    // Sorted by pid, the order ps prints: a "first root wins" rule would pick the orphan.
    const openers = parseSessionOpeners(parsePs([
      // An orphan left on the tty, adopted by launchd: a root too, but not the tab's opener.
      "   90     1 s004    90 caffeinate",
      "  101  2180 s004   300 login",
      "  102   101 s004   300 -zsh",
      "  300   102 s004   300 claude",
      "  400     1 ??     400 launchd",
      // A child whose pid wrapped below its root's: its parent is on the same tty, so it is no opener.
      "  650   701 s012   701 node",
      // A Topics PTY: no login, the root is the shell the server spawned.
      "  700  5000 s012   701 -zsh",
      "  701   700 s012   701 claude",
      "spazzatura",
    ].join("\n")));
    expect([...openers]).toEqual([["/dev/ttys004", 101], ["/dev/ttys012", 700]]);
  });
});

describe("parseLsofCwd", () => {
  it("pid → cartella", () => {
    expect([...parseLsofCwd("p300\nfcwd\nn/Users/a/repo\np301\nfcwd\nn/tmp\n")]).toEqual([
      [300, "/Users/a/repo"],
      [301, "/tmp"],
    ]);
  });
});

/** A fake runner that records calls and answers per command. */
function fakeRunner(answers: Record<string, string | Error>) {
  const calls: Array<[string, string[]]> = [];
  const run: Runner = async (file, args) => {
    calls.push([file, args]);
    const key = `${file} ${args.find((a) => !a.startsWith("-") ) ?? ""}`;
    const a = answers[key] ?? answers[file];
    if (a instanceof Error) throw a;
    return a ?? "";
  };
  return { run, calls };
}

const topicsRow = {
  id: "topics:abc", source: "topics" as const, title: "Claude", command: "claude-code",
  cwd: "/r", tty: null, busy: true, sessionId: "abc",
};

describe("createLiveTerminals", () => {
  it("unisce Topics, tmux e Terminal; una sorgente rotta non spegne le altre", async () => {
    const { run } = fakeRunner({
      "tmux list-panes": "%1\ts\t0\t0\t/dev/ttys001\tzsh\t/r\ts\n",
      osascript: new Error("not authorized"),
      ps: "  50  49 s001  50 zsh",
    });
    const svc = createLiveTerminals({
      topics: () => [topicsRow], topicsScreen: async () => null, topicsSend: () => true,
      run, sources: { tmux: true, terminal: true }, log: () => {},
    });
    const rows = await svc.list();
    expect(rows.map((r) => r.id)).toEqual(["topics:abc", "tmux:%1"]);
    expect(rows[1].command).toBe("zsh");
  });

  it("tmux sempre con -u: sotto launchd, senza locale UTF-8, i tab del formato diventano _", async () => {
    const { run, calls } = fakeRunner({ "tmux list-panes": "%1\ts\t0\t0\t/dev/ttys001\tzsh\t/r\ts\n" });
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, sources: { tmux: true, terminal: false }, log: () => {},
    });
    await svc.list();
    await svc.screen("tmux:%1");
    const tmuxCalls = calls.filter(([f]) => f === "tmux");
    expect(tmuxCalls.length).toBe(2);
    for (const [, args] of tmuxCalls) expect(args[0]).toBe("-u");
  });

  it("Terminal.app che non risponde si salta per un minuto, così la lista non lo aspetta ogni volta", async () => {
    const { run, calls } = fakeRunner({ osascript: new Error("timed out") });
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true }, log: () => {},
    });
    const asked = () => calls.filter(([f]) => f === "osascript").length;
    await svc.list({ force: true });
    expect(asked()).toBe(1);
    t += 30_000;
    await svc.list({ force: true });
    expect(asked()).toBe(1);
    t += 31_000;
    await svc.list({ force: true });
    expect(asked()).toBe(2);
  });

  // Terminal.app (pid 2180) opens each tab with a login, and the shell runs under it.
  const tab004 = "  40  2180 s004  41 login\n  41  40 s004  41 -zsh";
  const tab006 = "  60  2180 s006  62 login\n  61  60 s006  62 -zsh\n  62  61 s006  62 claude";
  const kill = () => Object.assign(new Error("Command failed: osascript"), { killed: true, signal: "SIGTERM", code: null });
  /** Lets the background Terminal.app read finish. */
  const settle = () => new Promise((r) => setTimeout(r, 0));

  /**
   * A service after one good read of `tabs` (with `ps` as given), plus `fail()`:
   * the next read is killed, and once it lands the list is stale. The first list
   * after the kill still serves the old rows as fresh: the read is in flight,
   * nothing is known to be failing yet.
   */
  async function afterGoodRead(tabs: string, ps: string | Error, topics: LiveTerminal[] = []) {
    const answers: Record<string, string | Error> = { osascript: tabs, ps };
    const { run, calls } = fakeRunner(answers);
    const clock = { t: 1_000 };
    const svc = createLiveTerminals({
      topics: () => topics, topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => clock.t, ttlMs: 0, sources: { tmux: false, terminal: true }, log: () => {},
    });
    const ids = async () => (await svc.list({ force: true })).map((r) => r.id);
    await svc.list({ force: true });
    const fail = async (psDuringOutage: string | Error) => {
      answers.osascript = kill();
      answers.ps = psDuringOutage;
      clock.t += 5_000;
      await svc.list({ force: true });
      await settle();
      // The flag follows the rows a list served: the next one reads stale.
      await svc.list({ force: true });
      expect(svc.terminalAppRead().state).toBe("stale");
    };
    return { svc, ids, fail, answers, calls, clock };
  }

  it("Terminal.app in timeout dopo una lettura buona: resta l'elenco di prima, non uno vuoto, per 5 minuti al massimo", async () => {
    // 12/10, 20:18: one osascript killed on a loaded Mac emptied the list for a
    // minute, and readers took four live tabs for closed.
    const { svc, ids, answers, calls, clock } = await afterGoodRead(
      "/dev/ttys004\tjcode 1\n/dev/ttys006\tjcode 2\n",
      // Both tabs keep their session for the whole outage.
      `${tab004}\n${tab006}`,
    );
    const asked = () => calls.filter(([f]) => f === "osascript").length;
    const good = ["terminal:ttys004", "terminal:ttys006"];
    expect(await ids()).toEqual(good);
    expect(svc.terminalAppRead()).toEqual({ state: "fresh", readAt: new Date(1_000).toISOString() });

    // The read is killed: while it runs the old rows are served at once, then
    // the same rows are flagged stale with the time of the good read.
    answers.osascript = kill();
    clock.t += 10_000;
    const before = asked();
    expect(await ids()).toEqual(good);
    expect(asked()).toBe(before + 1);
    await settle();
    expect(await ids()).toEqual(good);
    expect(svc.terminalAppRead()).toEqual({ state: "stale", readAt: new Date(1_000).toISOString() });

    // During the pause osascript is not asked, and the list is still the previous one.
    clock.t += 30_000;
    expect(await ids()).toEqual(good);
    expect(asked()).toBe(before + 1);

    // Still failing past five minutes from the good read: the old list no longer counts.
    clock.t = 1_000 + 5 * 60_000 + 1;
    expect(await ids()).toEqual([]);
    expect(svc.terminalAppRead().state).toBe("unread");

    // Back to reachable: the list does not wait, the read lands for the next one.
    answers.osascript = "/dev/ttys004\tjcode 1\n";
    clock.t += 61_000;
    expect(await ids()).toEqual([]);
    await settle();
    expect(await ids()).toEqual(["terminal:ttys004"]);
    expect(svc.terminalAppRead().state).toBe("fresh");
  });

  it("Terminal.app: guasto oltre 5 minuti, pausa finita, osascript lento: la lista non lo aspetta, risponde subito «unread»", async () => {
    // A runner of its own: a pending osascript is what a slow one looks like.
    let listing: () => Promise<string> = async () => "/dev/ttys004\tviva\n";
    const run: Runner = (file) => (file === "osascript" ? listing() : Promise.resolve(file === "ps" ? tab004 : ""));
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [topicsRow], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true }, log: () => {},
    });
    const ids = async () => (await svc.list({ force: true })).map((r) => r.id);
    expect(await ids()).toEqual(["topics:abc", "terminal:ttys004"]);

    // The read fails and stays failed past the pause and past the five minutes.
    listing = () => Promise.reject(kill());
    t += 5_000;
    await ids();
    await settle();
    t = 1_000 + 5 * 60_000 + 61_000;

    // osascript now hangs: the list answers at once, Topics' rows included.
    let finish!: (out: string) => void;
    listing = () => new Promise((resolve) => { finish = resolve; });
    const started = performance.now();
    expect(await ids()).toEqual(["topics:abc"]);
    expect(performance.now() - started).toBeLessThan(100);
    expect(svc.terminalAppRead()).toEqual({ state: "unread", readAt: new Date(1_000).toISOString() });

    // The read behind it lands for the next list.
    finish("/dev/ttys004\tviva\n");
    await settle();
    expect(await ids()).toEqual(["topics:abc", "terminal:ttys004"]);
    expect(svc.terminalAppRead().state).toBe("fresh");
  });

  it("Terminal.app: un log che lancia durante la lettura in background non lascia rejection non gestite", async () => {
    // server.ts exits the process on an unhandled rejection: the background read must swallow it.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let listing: () => Promise<string> = async () => "/dev/ttys004\tviva\n";
      const run: Runner = (file) => (file === "osascript" ? listing() : Promise.resolve(file === "ps" ? tab004 : ""));
      let t = 1_000;
      const svc = createLiveTerminals({
        topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
        run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true },
        log: () => { throw new Error("log rotto"); },
      });
      expect((await svc.list({ force: true })).map((r) => r.id)).toEqual(["terminal:ttys004"]);
      // The background read fails, and so does every log line about it.
      listing = () => Promise.reject(kill());
      t += 5_000;
      expect((await svc.list({ force: true })).map((r) => r.id)).toEqual(["terminal:ttys004"]);
      await settle();
      await settle();
      expect(unhandled).toEqual([]);
      // The failure still counted: the rows are stale, the pause is on.
      await svc.list({ force: true });
      expect(svc.terminalAppRead().state).toBe("stale");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("Terminal.app vecchio: una tab chiusa durante il guasto sparisce subito, una ancora viva resta", async () => {
    const { ids, fail, answers } = await afterGoodRead("/dev/ttys004\tviva\n/dev/ttys006\tchiusa\n", `${tab004}\n${tab006}`);
    // Meanwhile the ttys006 tab is closed: its session is gone from ps.
    await fail(`${tab004}\n  900  1 ??  900 launchd`);
    expect(await ids()).toEqual(["terminal:ttys004"]);

    // Without a ps reading nothing can be checked: the stale rows stay as they are.
    answers.ps = new Error("ps failed");
    expect(await ids()).toEqual(["terminal:ttys004", "terminal:ttys006"]);
  });

  it("Terminal.app vecchio: una tab chiusa il cui tty è già di un altro processo sparisce, non resta come fantasma", async () => {
    // macOS hands the freed ttys006 straight to the next process that opens a tty:
    // here a Topics PTY (spawned by the server, pid 5000) running claude.
    const { svc, ids, fail } = await afterGoodRead(
      "/dev/ttys004\tviva\n/dev/ttys006\tchiusa\n", `${tab004}\n${tab006}`, [{ ...topicsRow, tty: "/dev/ttys006" }],
    );
    await fail(`${tab004}\n  700  5000 s006  701 -zsh\n  701  700 s006  701 claude`);
    expect(await ids()).toEqual(["topics:abc", "terminal:ttys004"]);
    // The surviving tab still reads as itself: its login 40 is alive on ttys004.
    const rows = await svc.list({ force: true });
    expect(rows.find((r) => r.id === "terminal:ttys004")?.command).toBe("zsh");
  });

  it("Terminal.app vecchio: lo stesso pid su un altro tty non è più quella tab", async () => {
    const { ids, fail } = await afterGoodRead("/dev/ttys004\tviva\n/dev/ttys006\tspostata\n", `${tab004}\n${tab006}`);
    // Login 60 is alive, but on ttys008: ttys006 is not the tab it opened any more.
    await fail(`${tab004}\n  60  2180 s008  61 login\n  61  60 s008  61 -zsh`);
    expect(await ids()).toEqual(["terminal:ttys004"]);
  });

  it("Terminal.app vecchio: il ripiego «il tty ha un processo» vale solo se ps era fallito alla lettura buona", async () => {
    // ps read fine, but ttys006 had no process then: no identity, so a process
    // that turns up on it later is not the tab.
    const noProcess = await afterGoodRead("/dev/ttys004\tviva\n/dev/ttys006\tvuota\n", tab004);
    await noProcess.fail(`${tab004}\n  700  5000 s006  700 -zsh`);
    expect(await noProcess.ids()).toEqual(["terminal:ttys004"]);

    // ps failed on the good read: no openers at all, the tty check is all there is.
    const psFailed = await afterGoodRead("/dev/ttys004\tviva\n/dev/ttys006\tviva anche lei\n", new Error("ps failed"));
    await psFailed.fail(`${tab004}\n  61  60 s006  61 -zsh`);
    expect(await psFailed.ids()).toEqual(["terminal:ttys004", "terminal:ttys006"]);
    psFailed.answers.ps = tab004;
    expect(await psFailed.ids()).toEqual(["terminal:ttys004"]);
  });

  it("Terminal.app che non si è mai letto: zero righe e stato «unread», non un elenco vuoto spacciato per vero", async () => {
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run: fakeRunner({ osascript: new Error("boom") }).run, ttlMs: 0,
      sources: { tmux: false, terminal: true }, log: () => {},
    });
    expect(await svc.list({ force: true })).toEqual([]);
    expect(svc.terminalAppRead()).toEqual({ state: "unread", readAt: null });
    const off = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run: fakeRunner({}).run, sources: { tmux: false, terminal: false },
    });
    expect(off.terminalAppRead().state).toBe("off");
  });

  it("Terminal.app in timeout: una riga sola per stato, senza l'oggetto errore; il rientro si annuncia una volta", async () => {
    // The shape osascript really rejects with when the kill arrives: a multi-line message, no stderr.
    const killed = Object.assign(
      new Error('Command failed: osascript -e tell application "Terminal"\n  return (count of windows)\nend tell'),
      { killed: true, signal: "SIGTERM", code: null },
    );
    const answers: Record<string, string | Error> = { osascript: killed };
    const { run, calls } = fakeRunner(answers);
    const logs: Array<{ msg: string; err?: unknown }> = [];
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true },
      log: (msg, err) => { logs.push({ msg, err }); },
    });
    const asked = () => calls.filter(([f]) => f === "osascript").length;
    // Five timeouts in a row, each one past the pause, so osascript really runs every time.
    for (let i = 0; i < 5; i++) {
      await svc.list({ force: true });
      t += 61_000;
    }
    expect(asked()).toBe(5);
    expect(logs.length).toBe(1);
    expect(logs[0].msg).not.toContain("\n");
    expect(logs[0].err).toBeUndefined();
    expect(logs[0].msg).toMatch(/ucciso dopo 4000 ms/);
    expect(logs[0].msg).toMatch(/Automazione/);
    // Terminal.app answers again: one line saying so, nothing more.
    answers.osascript = "";
    await svc.list({ force: true });
    expect(logs.length).toBe(2);
    expect(logs[1].msg).toMatch(/di nuovo raggiungibile/);
    expect(logs[1].err).toBeUndefined();
    // Still reachable: nothing more. The same timeout after the recovery is news again.
    await svc.list({ force: true });
    expect(logs.length).toBe(2);
    answers.osascript = killed;
    await svc.list({ force: true });
    expect(logs.length).toBe(3);
    expect(logs[2].msg).toMatch(/ucciso dopo 4000 ms/);
  });

  it("Terminal.app: se la causa cambia senza un successo in mezzo, la riga si riscrive; la stessa causa resta muta", async () => {
    const commandLine = 'Command failed: osascript -e tell application "Terminal"\n  return 1\nend tell';
    const kill = Object.assign(new Error(commandLine), { killed: true, signal: "SIGTERM", code: null });
    const refusal = Object.assign(new Error(commandLine), {
      killed: false, signal: null, code: 1,
      stderr: "\n  execution error: Not authorized to send Apple events to Terminal. (-1743)\n",
    });
    const answers: Record<string, string | Error> = { osascript: kill };
    const { run } = fakeRunner(answers);
    const logs: string[] = [];
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true },
      log: (msg) => { logs.push(msg); },
    });
    const round = async () => { await svc.list({ force: true }); t += 61_000; };
    await round(); await round();
    answers.osascript = refusal;
    await round(); await round();
    // Same kind (failed), different reason: the reason is part of the state too.
    answers.osascript = Object.assign(new Error(commandLine), {
      killed: false, signal: null, code: 1,
      stderr: "execution error: Terminal got an error: Connection is invalid. (-609)\n",
    });
    await round(); await round();
    expect(logs.length).toBe(3);
    // A kill keeps its two hypotheses: the Mac was slow, or the permission is pending/denied.
    expect(logs[0]).toMatch(/ucciso/);
    expect(logs[0]).toMatch(/Mac lento, o permesso di Automazione in attesa\/negato/);
    // -1743 IS the denied Automation permission: the line says so in Italian,
    // next to osascript's own English text, and does not blame a slow Mac.
    expect(logs[1]).toMatch(/osascript fallito/);
    expect(logs[1]).toMatch(/permesso di Automazione negato/);
    expect(logs[1]).toContain("-1743");
    expect(logs[1]).not.toMatch(/Mac lento/);
    // Any other immediate failure says its own reason, nothing about Automation.
    expect(logs[2]).toContain("-609");
    expect(logs[2]).not.toMatch(/Mac lento|Automazione/);
    // The exit code is the clue when stderr is the only text.
    for (const l of logs.slice(1)) expect(l).toContain("code=1");
    for (const l of logs) expect(l).not.toContain("Command failed");
  });

  it("Terminal.app: -1743 dopo un'altra riga di stderr, o solo nel messaggio, nomina comunque l'Automazione", async () => {
    // osascript can print a warning before the refusal, and a runner can reject
    // without a stderr field: the code is looked for in all of the text, not
    // only in the line that becomes the reason.
    const refusal = "62:118: execution error: Not authorized to send Apple events to Terminal. (-1743)";
    const answers: Record<string, string | Error> = {
      osascript: Object.assign(new Error("Command failed: osascript -e x"), {
        killed: false, signal: null, code: 1,
        stderr: `osascript: OpenScripting.framework - scripting addition warning\n${refusal}\n`,
      }),
    };
    const { run } = fakeRunner(answers);
    const logs: string[] = [];
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true },
      log: (msg) => { logs.push(msg); },
    });
    await svc.list({ force: true }); t += 61_000;
    answers.osascript = Object.assign(new Error(`Command failed: osascript -e x\n${refusal}\n`), {
      killed: false, signal: null, code: 1,
    });
    await svc.list({ force: true });
    expect(logs).toHaveLength(2);
    for (const l of logs) {
      expect(l).toMatch(/^Terminal\.app: osascript fallito \(permesso di Automazione negato\)/);
      expect(l).not.toMatch(/Mac lento/);
    }
  });

  it("Terminal.app: un timeout e poi un fallimento immediato senza motivo sono due righe, non una", async () => {
    // Both carry no reason (no stderr, only the "Command failed:" preamble):
    // the kind alone must tell them apart.
    const commandLine = 'Command failed: osascript -e tell application "Terminal"\n  return 1\nend tell';
    const answers: Record<string, string | Error> = {
      osascript: Object.assign(new Error(commandLine), { killed: true, signal: "SIGTERM", code: null }),
    };
    const { run } = fakeRunner(answers);
    const logs: string[] = [];
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true },
      log: (msg) => { logs.push(msg); },
    });
    await svc.list({ force: true }); t += 61_000;
    answers.osascript = Object.assign(new Error(commandLine), { killed: false, signal: null, code: 1 });
    await svc.list({ force: true });
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/ucciso/);
    expect(logs[0]).toMatch(/ killed=true signal=SIGTERM$/);
    // Without stderr the exit code is the only clue; a field without a value is left out.
    expect(logs[1]).toMatch(/^Terminal\.app: osascript fallito code=1 killed=false$/);
  });

  it("Terminal.app: osascript che non c'e' (ENOENT sotto Bun) scrive il codice, mai «undefined», e niente Automazione", async () => {
    // The REAL rejection of Bun's execFile for a missing binary: code "ENOENT",
    // and no killed or signal fields at all.
    const run: Runner = (file, args, opts) =>
      defaultRunner(file === "osascript" ? "/nonexistent-dir/osascript" : file, args, opts);
    const logs: string[] = [];
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, ttlMs: 0, sources: { tmux: false, terminal: true },
      log: (msg) => { logs.push(msg); },
    });
    await svc.list({ force: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^Terminal\.app: osascript fallito: /);
    expect(logs[0]).toContain("code=ENOENT");
    expect(logs[0]).not.toContain("undefined");
    expect(logs[0]).not.toMatch(/Mac lento|Automazione/);
  });

  it("Terminal.app: la stessa causa che dura si riscrive ogni 30 minuti, non a ogni tentativo", async () => {
    // Without a heartbeat, a line from this morning was the only sign that
    // Terminal.app is STILL unreachable, indistinguishable from "nobody looked".
    const kill = Object.assign(
      new Error('Command failed: osascript -e tell application "Terminal"\n  return 1\nend tell'),
      { killed: true, signal: "SIGTERM", code: null },
    );
    const { run, calls } = fakeRunner({ osascript: kill });
    const logs: string[] = [];
    let t = 1_000;
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, now: () => t, ttlMs: 0, sources: { tmux: false, terminal: true },
      log: (msg) => { logs.push(msg); },
    });
    const round = async () => { await svc.list({ force: true }); t += 61_000; };
    // 30 attempts, the last one 29.5 minutes after the first: still one line.
    for (let i = 0; i < 30; i++) await round();
    expect(calls.filter(([f]) => f === "osascript")).toHaveLength(30);
    expect(logs).toHaveLength(1);
    // The next attempt is past 30 minutes: the same line again, once.
    await round();
    expect(logs).toHaveLength(2);
    expect(logs[1]).toBe(logs[0]);
  });

  it("defaultRunner: l'errore respinto porta stderr, dove sta il motivo vero", async () => {
    const err = await defaultRunner("sh", ["-c", "echo boom >&2; exit 3"]).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect(String((err as { stderr?: unknown }).stderr)).toContain("boom");
  });

  it("tmux: testo letterale e Invio in due chiamate, così «Enter» scritto resta testo", async () => {
    const { run, calls } = fakeRunner({});
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, sources: { tmux: true, terminal: false },
    });
    expect(await svc.send("tmux:%3", "scrivi Enter")).toBe(true);
    const sends = calls.filter(([f, a]) => f === "tmux" && a.includes("send-keys")).map(([, a]) => a.slice(a.indexOf("send-keys")));
    expect(sends).toEqual([
      ["send-keys", "-t", "%3", "-l", "--", "scrivi Enter"],
      ["send-keys", "-t", "%3", "Enter"],
    ]);
  });

  it("Topics: Invio = \\r in coda, senza Invio il testo e basta", async () => {
    const got: string[] = [];
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null,
      topicsSend: (_id, d) => { got.push(d); return true; },
      run: fakeRunner({}).run, sources: { tmux: false, terminal: false },
    });
    await svc.send("topics:abc", "ls");
    await svc.send("topics:abc", "\x03", { enter: false });
    expect(got).toEqual(["ls\r", "\x03"]);
  });

  it("un id che non ha la forma della sua sorgente non arriva a tmux né a osascript", async () => {
    const { run, calls } = fakeRunner({});
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, sources: { tmux: true, terminal: true },
    });
    expect(await svc.send("tmux:-t%1", "x")).toBe(false);
    expect(await svc.send("terminal:../../x", "x")).toBe(false);
    expect(await svc.screen("tmux:%1;rm")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("Terminal.app: senza Invio non si può scrivere, e lo dice: il terminale c'è, quindi non è un 404", async () => {
    const { run, calls } = fakeRunner({ osascript: "ok" });
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, sources: { tmux: false, terminal: true },
    });
    await expect(svc.send("terminal:ttys004", "x", { enter: false })).rejects.toBeInstanceOf(SendRefusedError);
    expect(calls.some(([f]) => f === "osascript")).toBe(false);
    expect(await svc.send("terminal:ttys004", "x")).toBe(true);
    expect(calls.at(-1)?.[1].slice(-2)).toEqual(["/dev/ttys004", "x"]);
  });

  it("Terminal.app: un terminale sparito resta false (404), non un rifiuto", async () => {
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run: fakeRunner({ osascript: "missing" }).run, sources: { tmux: false, terminal: true },
    });
    expect(await svc.send("terminal:ttys004", "x")).toBe(false);
  });

  it("lo schermo di Terminal arriva con i CR del Mac classico: diventano a capo", async () => {
    const { run } = fakeRunner({ osascript: "riga 1\rriga 2\r\r" });
    const svc = createLiveTerminals({
      topics: () => [], topicsScreen: async () => null, topicsSend: () => true,
      run, sources: { tmux: false, terminal: true },
    });
    expect((await svc.screen("terminal:ttys004"))?.text).toBe("riga 1\nriga 2");
  });
});
