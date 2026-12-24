/**
 * L'argv delle CLI come CONTRATTO.
 *
 * Questi non sono test di logica: sono fotografie. Il valore sta tutto nel
 * fatto che, se qualcuno tocca una flag, il rosso arriva QUI e non in
 * produzione al primo turno — che è com'è andata finora, visto che nessun test
 * del repo nominava `--include-partial-messages` o `--setting-sources`.
 *
 * Quando un cambio è voluto si aggiorna la fotografia, e il diff del commit
 * mostra esattamente cosa si è deciso di cambiare. Quando non lo è, il rosso è
 * la domanda giusta al momento giusto.
  * @covers CCLI-07, CCLI-13, CHAT-FORK-02
 */
import { describe, expect, test } from "bun:test";
import { autonomousCompactWindow, buildClaudeArgs, buildClaudeOneshotArgs, resolveToolTrim, TRIMMED_TOOLS_CHAT, TRIMMED_TOOLS_DISPATCHED, HEADLESS_DISALLOWED_TOOLS, NATIVE_DELEGATION_TOOLS } from "./args";
import { buildCodexArgs, buildCodexOneshotArgs } from "../codex/args";

const BASE = {
  permissionMode: "acceptEdits",
  model: "claude-opus-5[1m]",
  mcpConfigPath: "/tmp/topics-mcp/topic-7.json",
  mcpStrict: true,
  permissionPromptTool: "mcp__topics__approval_prompt",
  appendSystemPrompt: "<prompt di sistema>",
  claudeSessionId: "11111111-2222-3333-4444-555555555555",
  isNewSession: true,
} as const;

describe("buildClaudeArgs — il deferral degli schemi MCP", () => {
  // Non è una preferenza: è la voce più grossa del prefisso. Con la flotta
  // reale (161 tool) il prefisso passa da 127.073 a 36.167 token — e il
  // prefisso lo ripaga OGNI richiesta del turno. Se qualcuno toglie questa
  // flag, ogni chat torna a pagare 90.906 token per richiesta in silenzio.
  test("`--settings` porta ENABLE_TOOL_SEARCH, e viene PRIMA del prompt di sistema", () => {
    const args = buildClaudeArgs({ ...BASE, toolSearch: "1" });
    const i = args.indexOf("--settings");
    expect(i).toBeGreaterThan(-1);
    expect(JSON.parse(args[i + 1])).toEqual({ env: { ENABLE_TOOL_SEARCH: "1" } });
    expect(i).toBeLessThan(args.indexOf("--append-system-prompt"));
  });

  test("va su `--settings` e NON sull'ambiente: `--setting-sources user` farebbe vincere il file dell'utente", () => {
    // Misurato: con `ENABLE_TOOL_SEARCH=1` nell'ambiente di processo il
    // prefisso resta byte-identico (cache_read pieno). L'unico canale che
    // scavalca `~/.claude/settings.json` è questa flag.
    const args = buildClaudeArgs({ ...BASE, toolSearch: "1" });
    expect(args).toContain("--setting-sources");
    expect(args.join(" ")).toContain('"ENABLE_TOOL_SEARCH":"1"');
  });

  test("null non emette la flag: la CLI resta ai suoi settings", () => {
    expect(buildClaudeArgs({ ...BASE, toolSearch: null })).not.toContain("--settings");
  });
});

describe("buildClaudeArgs — il cancello sulle immagini nel contesto", () => {
  // La voce di spesa piu' grossa misurata il 10/08 sugli agenti dispacciati: il
  // 95% del volume dei transcript sono tool_result, il 97% di quelli e' Read, e
  // i Read grossi sono SCREENSHOT (~132 kB l'uno). 7 task su 12, il 25% del
  // volume totale. Il prompt lo vietava gia' (per il browser) e non e' bastato.
  function guard(opts: Record<string, unknown>) {
    const args = buildClaudeArgs({ ...BASE, ...opts } as never);
    const i = args.indexOf("--settings");
    return i < 0 ? null : JSON.parse(args[i + 1]!);
  }

  test("acceso: hook PreToolUse su Read, e il deferral NON viene perso", () => {
    const s = guard({ toolSearch: "1", blockImageReads: true });
    expect(s.hooks.PreToolUse[0].matcher).toBe("Read");
    // Un solo `--settings` (la CLI prende l'ultimo): il deferral vale -71,5% di
    // prefisso, perderlo per il cancello sarebbe uno scambio in perdita.
    expect(s.env.ENABLE_TOOL_SEARCH).toBe("1");
    expect(buildClaudeArgs({ ...BASE, toolSearch: "1", blockImageReads: true })
      .filter((a) => a === "--settings").length).toBe(1);
  });

  test("spento per le chat: nessun hook quando non e' un agente del board", () => {
    // Una persona in chat puo' volere aprire un'immagine; un agente che consegna
    // una prova di review no, gli basta il path.
    expect(guard({ toolSearch: "1", blockImageReads: false })?.hooks).toBeUndefined();
  });

  test("il comando dell'hook rifiuta le immagini e lascia passare il codice", async () => {
    // Un cancello che non ha mai detto di no non e' un cancello: qui si esegue
    // davvero, con l'argv vero.
    const cmd = guard({ blockImageReads: true }).hooks.PreToolUse[0].hooks[0].command;
    const run = async (path: string) => {
      const p = Bun.spawn(["sh", "-c", cmd], { stdin: new TextEncoder().encode(JSON.stringify({ tool_input: { file_path: path } })), stdout: "pipe", stderr: "pipe" });
      return await p.exited;
    };
    expect(await run("/x/shot.png")).toBe(2);
    expect(await run("/x/clip.webm")).toBe(2);
    expect(await run("/x/server.ts")).toBe(0);
    expect(await run("")).toBe(0);
    expect(buildClaudeArgs({ ...BASE })).not.toContain("--settings");
  });
});

describe("buildClaudeArgs — gli hook di Topics viaggiano con lo spawn", () => {
  // They used to come from the GLOBAL `~/.claude/settings.json`, so they fired
  // in every Claude session of the machine. Now only in those Topics launches,
  // and the CLI takes one `--settings`, the last one.
  const SCRIPT = "/home/me/.topics/claude-hooks/post-hook.sh";
  const EVENTS = ["Notification", "PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"];
  function settingsOf(args: string[]) {
    expect(args.filter((a) => a === "--settings").length).toBe(1);
    return JSON.parse(args[args.indexOf("--settings") + 1]!);
  }

  test("agente del board: UN --settings con i 7 eventi, il cancello su PreToolUse e le altre leve", () => {
    const s = settingsOf(buildClaudeArgs({
      ...BASE, hooksScriptPath: SCRIPT, blockImageReads: true,
      toolSearch: "1", mcpOutputTokens: 4000, slimSkillListing: true,
    }));
    expect(Object.keys(s.hooks).sort()).toEqual(EVENTS);
    // PreToolUse carries BOTH: ours (every tool) and the guard (Read).
    const beforeToolMatchers = s.hooks.PreToolUse;
    expect(beforeToolMatchers.map((m: { matcher?: string }) => m.matcher ?? "*")).toEqual(["*", "Read"]);
    expect(beforeToolMatchers[0].hooks[0].command).toBe(`"${SCRIPT}" PreToolUse`);
    expect(s.hooks.Stop[0].hooks[0]).toMatchObject({ command: `"${SCRIPT}" Stop`, async: true, timeout: 5 });
    expect(s.env).toEqual({ ENABLE_TOOL_SEARCH: "1", MAX_MCP_OUTPUT_TOKENS: "4000" });
    expect(s.skillListingMaxDescChars).toBe(1);
  });

  test("chat: gli hook ci sono anche senza cancello, e il deferral resta", () => {
    const s = settingsOf(buildClaudeArgs({ ...BASE, hooksScriptPath: SCRIPT, toolSearch: "1" }));
    expect(Object.keys(s.hooks).sort()).toEqual(EVENTS);
    expect(s.hooks.PreToolUse.length).toBe(1);
    expect(s.env.ENABLE_TOOL_SEARCH).toBe("1");
  });

  test("da soli bastano a emettere il --settings", () => {
    const s = settingsOf(buildClaudeArgs({ ...BASE, hooksScriptPath: SCRIPT }));
    expect(Object.keys(s)).toEqual(["hooks"]);
  });
});

describe("buildClaudeArgs — gli schemi dei tool che il differimento non tocca", () => {
  // Decomposto per ablazione appaiata il 11/08/2026 (CLI 2.1.227, HOME reale,
  // rumore di fondo 0-4 token): dei 34.845 token di prefisso su opus-5[1m],
  // `Workflow` da solo ne vale 7.856 — il 22,5%, più di CLAUDE.md e del
  // catalogo skill messi insieme — ed è un tool che la sua stessa descrizione
  // vieta senza un consenso umano esplicito, che a un agente dispacciato non
  // arriva. I quattro insieme: −13.176 a ogni richiesta.
  test("dispacciato: UN argomento a virgole, non un variadico", () => {
    const args = buildClaudeArgs({ ...BASE, toolTrim: "dispatched" } as never);
    const i = args.indexOf("--disallowed-tools");
    expect(i).toBeGreaterThan(-1);
    // Il valore è UNA stringa sola. `--disallowed-tools A B C` è variadico e in
    // mezzo all'argv si mangerebbe la flag successiva.
    expect(args[i + 1]).toBe("Workflow,Artifact,ReportFindings,ListAgents,AskUserQuestion,Agent,Read(//**/.topics-secrets/**)");
    expect(args[i + 2]).toStartWith("--");
  });

  test("chat: the trim keeps `Workflow`, the native delegation list drops it", () => {
    // The trim's criterion still keeps it in a chat (the person can give the
    // consent its description asks for): `TRIMMED_TOOLS_CHAT` has no
    // `Workflow`. But a workflow's `agent()` calls are native sub-agents
    // Topics cannot see, so `NATIVE_DELEGATION_TOOLS` takes it off anyway.
    const args = buildClaudeArgs({ ...BASE, toolTrim: "chat" } as never);
    const i = args.indexOf("--disallowed-tools");
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe("Artifact,ReportFindings,ListAgents,AskUserQuestion,Agent,Workflow,Read(//**/.topics-secrets/**)");
    expect(args[i + 2]).toStartWith("--");
  });

  test("i nomi sono esportati: il banco confronta il registro dei bracci con QUESTE liste", () => {
    // Se qualcuno aggiunge un nome qui senza che il banco lo sappia, il
    // cancello «stesso registro nei due bracci» diventa rosso — che è il modo
    // giusto di accorgersene.
    expect([...TRIMMED_TOOLS_CHAT]).toEqual(["Artifact", "ReportFindings", "ListAgents"]);
    expect([...TRIMMED_TOOLS_DISPATCHED]).toEqual(["Workflow", "Artifact", "ReportFindings", "ListAgents"]);
    // La chat è un SOTTOINSIEME PROPRIO: due liste che divergessero su altro
    // sarebbero due criteri, non due livelli dello stesso criterio.
    for (const t of TRIMMED_TOOLS_CHAT) expect(TRIMMED_TOOLS_DISPATCHED).toContain(t);
    expect(TRIMMED_TOOLS_CHAT).not.toContain("Workflow" as never);
  });

  test("trim off: the registry stays whole, except the built-in question and the native delegation", () => {
    for (const args of [buildClaudeArgs({ ...BASE }), buildClaudeArgs({ ...BASE, toolTrim: null } as never)]) {
      expect(args[args.indexOf("--disallowed-tools") + 1]).toBe("AskUserQuestion,Agent,Workflow,Read(//**/.topics-secrets/**)");
    }
  });

  test("native Agent and Workflow are never offered: a chat or a card delegates through spawn_agent", () => {
    // Topic d740f8ae (pop-demo, 02/10-03/10): 11 native `Agent` calls plus
    // `SendMessage` to their native ids, none of them visible to Topics (no
    // pane, no list_agents, no per-machine cap, no wake of the parent).
    for (const toolTrim of ["chat", "dispatched", null]) {
      const args = buildClaudeArgs({ ...BASE, toolTrim } as never);
      // One flag only: the CLI is variadic here, and a second
      // `--disallowed-tools` would not be the place to read the whole list.
      expect(args.filter((a) => a === "--disallowed-tools")).toHaveLength(1);
      const list = args[args.indexOf("--disallowed-tools") + 1]!.split(",");
      expect(list).toContain("Agent");
      expect(list).toContain("Workflow");
      // A card has `Workflow` from the trim too: it is listed once.
      expect(new Set(list).size).toBe(list.length);
    }
    expect([...NATIVE_DELEGATION_TOOLS]).toEqual(["Agent", "Workflow"]);
    // Not part of the trim: `TOPICS_TOOL_TRIM=off` must not bring `Agent` back.
    for (const lista of [TRIMMED_TOOLS_CHAT, TRIMMED_TOOLS_DISPATCHED]) expect(lista).not.toContain("Agent" as never);
  });

  test("the built-in AskUserQuestion is never offered headless: 9 out of 9 died unanswered", () => {
    // CLI 2.1.285 registers it under `--print` and closes it with "The user
    // did not answer the questions." the moment its permission is granted
    // (topic 26826e4e, 29/09). The bridge tool waits for the person instead.
    for (const toolTrim of ["chat", "dispatched", null]) {
      const args = buildClaudeArgs({ ...BASE, toolTrim } as never);
      expect(args[args.indexOf("--disallowed-tools") + 1]!.split(",")).toContain("AskUserQuestion");
    }
    expect([...HEADLESS_DISALLOWED_TOOLS]).toEqual(["AskUserQuestion"]);
  });

  test("chi decide il taglio: dispacciato → quattro, chat → tre, `off` → nessuno", () => {
    // La scelta stava inline nello spawn, dentro un metodo privato che prende
    // solo un `sessionKey`: il braccio «dispacciato» si poteva controllare
    // guardando l'argv di un agente vivo, quello della CHAT solo se una chat
    // stava girando in quel momento. Provato per venti minuti, non ne è partita
    // nessuna. Qui la decisione è raggiungibile, quindi verificata.
    expect(resolveToolTrim({ dispatched: true, env: {} })).toBe("dispatched");
    expect(resolveToolTrim({ dispatched: false, env: {} })).toBe("chat");
    // La via d'uscita vale per tutti e due i bracci: un cancello che spegne solo
    // meta' dei casi e' peggio di nessun cancello, perche' sembra spento.
    expect(resolveToolTrim({ dispatched: true, env: { TOPICS_TOOL_TRIM: "off" } })).toBeNull();
    expect(resolveToolTrim({ dispatched: false, env: { TOPICS_TOOL_TRIM: "off" } })).toBeNull();
    // Un valore qualsiasi NON spegne: solo la parola `off`.
    expect(resolveToolTrim({ dispatched: false, env: { TOPICS_TOOL_TRIM: "0" } })).toBe("chat");
  });

  test("dalla decisione all'argv, senza anelli scoperti: una chat vede tre nomi", () => {
    // L'assertion che chiude il giro: la stessa funzione che lo spawn chiama,
    // infilata nella stessa funzione che costruisce l'argv.
    const chat = buildClaudeArgs({ ...BASE, toolTrim: resolveToolTrim({ dispatched: false, env: {} }) } as never);
    expect(chat[chat.indexOf("--disallowed-tools") + 1]).toBe("Artifact,ReportFindings,ListAgents,AskUserQuestion,Agent,Workflow,Read(//**/.topics-secrets/**)");
    const agente = buildClaudeArgs({ ...BASE, toolTrim: resolveToolTrim({ dispatched: true, env: {} }) } as never);
    expect(agente[agente.indexOf("--disallowed-tools") + 1]).toBe("Workflow,Artifact,ReportFindings,ListAgents,AskUserQuestion,Agent,Read(//**/.topics-secrets/**)");
    const spento = buildClaudeArgs({ ...BASE, toolTrim: resolveToolTrim({ dispatched: true, env: { TOPICS_TOOL_TRIM: "off" } }) } as never);
    expect(spento[spento.indexOf("--disallowed-tools") + 1]).toBe("AskUserQuestion,Agent,Workflow,Read(//**/.topics-secrets/**)");
  });

  test("`Read` is in neither trim list: the trim only drops what the session cannot use", () => {
    // The criterion is not "it weighs a lot", it is "the agent cannot use it
    // anyway". The native sub-agent goes for another reason, and sits in its
    // own list (`NATIVE_DELEGATION_TOOLS`), not here.
    for (const lista of [TRIMMED_TOOLS_CHAT, TRIMMED_TOOLS_DISPATCHED]) {
      expect(lista).not.toContain("Task" as never);
      expect(lista).not.toContain("Read" as never);
    }
  });
});

describe("buildClaudeArgs — il catalogo delle skill fuori dal prefisso", () => {
  // Misurato il 10/08/2026 con l'argv del dispatch vero (CLI 2.1.226, opus,
  // stessa cwd e stesso config MCP): l'elenco delle skill dell'utente pesa
  // 14.067 byte e vale 4.210 token di PREFISSO — che un task da ~40 turni
  // ripaga ogni volta, per una lista che l'agente non usa.
  function settings(opts: Record<string, unknown>) {
    const args = buildClaudeArgs({ ...BASE, ...opts } as never);
    const i = args.indexOf("--settings");
    return i < 0 ? null : JSON.parse(args[i + 1]!);
  }

  test("acceso: soli NOMI nell'elenco, e il deferral resta nello STESSO `--settings`", () => {
    const s = settings({ toolSearch: "1", slimSkillListing: true });
    expect(s.skillListingMaxDescChars).toBe(1);
    // La CLI prende l'ULTIMO `--settings`: un secondo flag farebbe sparire in
    // silenzio il deferral degli schemi (-71,5% di prefisso).
    expect(buildClaudeArgs({ ...BASE, toolSearch: "1", slimSkillListing: true })
      .filter((a) => a === "--settings").length).toBe(1);
    expect(s.env.ENABLE_TOOL_SEARCH).toBe("1");
  });

  test("1 e non 0: lo zero la CLI lo ignora e l'elenco resta intero", () => {
    // Misurato: `skillListingMaxDescChars: 0` lascia l'attachment `skill_listing`
    // identico al default (9.096 B), `1` lo porta a 2.130.
    expect(settings({ slimSkillListing: true })!.skillListingMaxDescChars).toBe(1);
  });

  test("da sola accende `--settings`: non dipende dal deferral", () => {
    const s = settings({ slimSkillListing: true });
    expect(s).toEqual({ skillListingMaxDescChars: 1 });
  });

  test("spento per le chat: una persona le skill le sceglie leggendo cosa fanno", () => {
    expect(settings({ toolSearch: "1", slimSkillListing: false })).toEqual({ env: { ENABLE_TOOL_SEARCH: "1" } });
    expect(buildClaudeArgs({ ...BASE })).not.toContain("--settings");
  });

  test("il tetto ai risultati MCP viaggia nello STESSO `--settings`, accanto al deferral", () => {
    // Default della CLI: 25.000 token (~100 kB) per singolo risultato — una
    // soglia che nella pratica non scatta mai. Misurato sui 15.464 risultati
    // MCP dei transcript reali: a 4.000 il volume cala del 73,6% e finisce su
    // file una chiamata su undici (a 25.000 il taglio è −27,8%).
    const s = settings({ toolSearch: "1", mcpOutputTokens: 4000 });
    expect(s.env).toEqual({ ENABLE_TOOL_SEARCH: "1", MAX_MCP_OUTPUT_TOKENS: "4000" });
    // Un solo `--settings`: la CLI prende l'ultimo, e perdere il deferral
    // (−71,5% di prefisso) per il tetto sarebbe uno scambio in perdita.
    expect(buildClaudeArgs({ ...BASE, toolSearch: "1", mcpOutputTokens: 4000 })
      .filter((a) => a === "--settings").length).toBe(1);
  });

  test("il tetto da solo accende `--settings`, e non porta con sé il deferral", () => {
    expect(settings({ mcpOutputTokens: 2500 })).toEqual({ env: { MAX_MCP_OUTPUT_TOKENS: "2500" } });
  });

  test("null/assente: nessun tetto imposto, e il gate può essere visto FALLIRE", () => {
    // `TOPICS_MCP_OUTPUT_TOKENS=off` deve poter riportare la sessione al
    // comportamento della CLI: senza questa via d'uscita la misura "prima"
    // non si può rifare.
    expect(settings({ toolSearch: "1", mcpOutputTokens: null })).toEqual({ env: { ENABLE_TOOL_SEARCH: "1" } });
    expect(buildClaudeArgs({ ...BASE, mcpOutputTokens: null })).not.toContain("--settings");
  });

  test("stringa e non numero: la CLI legge il blocco `env`, dove i valori sono testo", () => {
    const args = buildClaudeArgs({ ...BASE, mcpOutputTokens: 4000 });
    expect(args.join(" ")).toContain('"MAX_MCP_OUTPUT_TOKENS":"4000"');
  });

  test("le skill NON spariscono: `--disable-slash-commands` non compare", () => {
    // Il cambio toglie il CATALOGO, non la capacità: i nomi restano nell'elenco
    // e `Skill` resta chiamabile.
    expect(buildClaudeArgs({ ...BASE, slimSkillListing: true })).not.toContain("--disable-slash-commands");
    expect(buildClaudeArgs({ ...BASE, slimSkillListing: true })).not.toContain("--bare");
  });
});

describe("buildClaudeArgs — la fotografia", () => {
  test("sessione NUOVA, effort e strict attivi", () => {
    expect(buildClaudeArgs({ ...BASE, effort: "xhigh" })).toEqual([
      "--print",
      "--permission-mode", "acceptEdits",
      "--verbose",
      "--model", "claude-opus-5[1m]",
      "--effort", "xhigh",
      "--setting-sources", "user,project,local",
      "--mcp-config", "/tmp/topics-mcp/topic-7.json",
      "--strict-mcp-config",
      "--permission-prompt-tool", "mcp__topics__approval_prompt",
      "--disallowed-tools", "AskUserQuestion,Agent,Workflow,Read(//**/.topics-secrets/**)",
      "--append-system-prompt", "<prompt di sistema>",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--include-partial-messages",
      "--session-id", "11111111-2222-3333-4444-555555555555",
    ]);
  });

  test("forked chat, first start: the tail forks the parent at the point, onto OUR uuid", () => {
    const args = buildClaudeArgs({
      ...BASE, effort: null, isNewSession: false,
      forkFrom: { sessionId: "parent-0000", atUuid: "point-uuid-1" },
    });
    // The whole tail, in order: it decides what the branch's model remembers.
    expect(args.slice(-7)).toEqual([
      "--resume", "parent-0000",
      "--resume-session-at", "point-uuid-1",
      "--fork-session",
      "--session-id", "11111111-2222-3333-4444-555555555555",
    ]);
    // The branch's own id is never resumed on the forking start: it does not exist yet.
    expect(args.filter((a) => a === "--resume")).toHaveLength(1);
  });

  test("without a fork neither flag appears, on a minted or on a resumed session", () => {
    for (const isNewSession of [true, false]) {
      for (const forkFrom of [null, undefined]) {
        const args = buildClaudeArgs({ ...BASE, isNewSession, forkFrom });
        expect(args).not.toContain("--fork-session");
        expect(args).not.toContain("--resume-session-at");
      }
    }
  });

  test("sessione RIPRESA: `--resume` al posto di `--session-id`", () => {
    const args = buildClaudeArgs({ ...BASE, effort: null, isNewSession: false });
    expect(args).toContain("--resume");
    expect(args).not.toContain("--session-id");
    // La coda è la parte che decide se il modello ricorda: si guarda intera.
    expect(args.slice(-2)).toEqual(["--resume", "11111111-2222-3333-4444-555555555555"]);
  });

  test("senza effort la flag NON compare (la CLI usa il suo)", () => {
    expect(buildClaudeArgs({ ...BASE, effort: null })).not.toContain("--effort");
    expect(buildClaudeArgs({ ...BASE, effort: undefined })).not.toContain("--effort");
    expect(buildClaudeArgs({ ...BASE, effort: "" })).not.toContain("--effort");
  });

  test("senza strict il fleet MCP globale resta acceso: la flag non c'è", () => {
    const args = buildClaudeArgs({ ...BASE, effort: null, mcpStrict: false });
    expect(args).not.toContain("--strict-mcp-config");
    // …ma il file di sessione si passa comunque.
    expect(args).toContain("--mcp-config");
  });

  test("il canale di permesso c'è in OGNI modalità, bypassPermissions incluso", () => {
    // È l'invariante che il 7 agosto è costata tutti i tool MCP: un flag solo
    // non può desincronizzarsi da sé stesso solo se non è condizionato.
    for (const mode of ["bypassPermissions", "acceptEdits", "plan", "auto", "dontAsk"]) {
      const args = buildClaudeArgs({ ...BASE, effort: null, permissionMode: mode });
      const i = args.indexOf("--permission-prompt-tool");
      expect(i).toBeGreaterThanOrEqual(0);
      expect(args[i + 1]).toBe("mcp__topics__approval_prompt");
    }
  });

  test("ogni flag ha il suo valore subito dopo: niente coppie spaiate", () => {
    const takesValue = new Set([
      "--permission-mode", "--model", "--effort", "--setting-sources", "--mcp-config",
      "--permission-prompt-tool", "--append-system-prompt", "--input-format",
      "--output-format", "--session-id", "--resume", "--resume-session-at",
    ]);
    const forked = { sessionId: "parent-0000", atUuid: "point-uuid-1" };
    for (const args of [buildClaudeArgs({ ...BASE, effort: "high" }), buildClaudeArgs({ ...BASE, effort: "high", isNewSession: false, forkFrom: forked })]) {
      for (let i = 0; i < args.length; i++) {
        if (!takesValue.has(args[i]!)) continue;
        const value = args[i + 1];
        expect(value).toBeDefined();
        expect(value!.startsWith("--")).toBe(false);
        i++;
      }
    }
  });
});

describe("buildClaudeOneshotArgs — la fotografia", () => {
  test("con il config MCP vuoto", () => {
    expect(
      buildClaudeOneshotArgs({
        permissionMode: "bypassPermissions",
        model: "claude-sonnet-5",
        emptyMcpConfigPath: "/tmp/topics-mcp/oneshot-x.json",
      }),
    ).toEqual([
      "--print",
      "--permission-mode", "bypassPermissions",
      "--model", "claude-sonnet-5",
      "--setting-sources", "user,project,local",
      "--settings",
      '{"env":{"CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1","CLAUDE_CODE_DISABLE_CLAUDE_MDS":"1"},"outputStyle":"default","disableAllHooks":true}',
      "--mcp-config", "/tmp/topics-mcp/oneshot-x.json",
      "--strict-mcp-config",
      "--tools", "",
      "--output-format", "json",
    ]);
  });

  // The CLI's auto memory (the MEMORY.md index plus the instructions to write
  // it) follows the cwd, and a one-shot runs in $HOME: every title, goal judge
  // and model pick carried the user's personal index. Measured 29/09 on CLI
  // 2.1.284 with this builder's argv, cwd $HOME: 22,488 -> 11,821 prefix tokens.
  test("turns auto memory off, through the `--settings` block and not the process env", () => {
    const args = buildClaudeOneshotArgs({ permissionMode: "bypassPermissions", model: "m" });
    const i = args.indexOf("--settings");
    expect(i).toBeGreaterThan(-1);
    expect(JSON.parse(args[i + 1]!).env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
  });

  // Measured 14/10 on CLI 2.1.299: 14,879 -> 1,722 prefix tokens per title,
  // written to the 1h cache on every call and never read back.
  test("an internal job drops the user's CLAUDE.md, output style and hooks", () => {
    const args = buildClaudeOneshotArgs({ permissionMode: "bypassPermissions", model: "m" });
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe("1");
    expect(settings.outputStyle).toBe("default");
    expect(settings.disableAllHooks).toBe(true);
    // The user settings stay loaded: their `env` block may route the CLI.
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("user,project,local");
  });

  test("a reply the user reads keeps the user's context", () => {
    const args = buildClaudeOneshotArgs({ permissionMode: "bypassPermissions", model: "m", userFacing: true });
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
  });

  test("chat keeps its memory: the switch belongs to the one-shot only", () => {
    // A chat runs in its project folder and needs that memory. Even with every
    // lever of the `--settings` block on, the switch must not show up there.
    const chat = buildClaudeArgs({
      ...BASE,
      toolSearch: "1",
      slimSkillListing: true,
      mcpOutputTokens: 25_000,
      blockImageReads: true,
    });
    expect(chat.join(" ")).not.toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY");
  });

  test("MAI `--verbose`: con `--output-format json` stdout diventa l'array di eventi", () => {
    const args = buildClaudeOneshotArgs({ permissionMode: "bypassPermissions", model: "m" });
    expect(args).not.toContain("--verbose");
  });

  test("scrittura del config fallita: si ripiega senza scoping, non si inventa un path", () => {
    const args = buildClaudeOneshotArgs({ permissionMode: "bypassPermissions", model: "m", emptyMcpConfigPath: null });
    expect(args).not.toContain("--mcp-config");
    expect(args).not.toContain("--strict-mcp-config");
    // `--tools ""` resta: è quello che toglie gli schemi dei tool integrati.
    expect(args.slice(-4)).toEqual(["--tools", "", "--output-format", "json"]);
  });
});

// Guard: --setting-sources must never be empty in any Topics spawn.
// An empty value bypasses ~/.claude/settings.json, which carries ANTHROPIC_BASE_URL
// pointing to the local proxy. Without it, calls go directly to Anthropic and bypass
// the rate-limiting proxy entirely (measured: card 803aca76, 0/713 calls through proxy).
describe("proxy routing guard — --setting-sources must never be empty", () => {
  test("buildClaudeArgs keeps user,project,local so settings.json routes the proxy", () => {
    const args = buildClaudeArgs({ ...BASE, toolSearch: null });
    const idx = args.indexOf("--setting-sources");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("user,project,local");
    expect(args[idx + 1]).not.toBe("");
  });

  test("buildClaudeOneshotArgs keeps user,project,local so settings.json routes the proxy", () => {
    const args = buildClaudeOneshotArgs({ permissionMode: "bypassPermissions", model: "m" });
    const idx = args.indexOf("--setting-sources");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("user,project,local");
    expect(args[idx + 1]).not.toBe("");
  });
});

describe("buildCodexArgs — la fotografia", () => {
  const BRIDGE = { command: "/usr/local/bin/bun", args: ["/srv/topics/mcp.ts", "--session", "topic:7"] };

  test("modello esplicito, sandbox, bridge e tier di reasoning", () => {
    expect(
      buildCodexArgs({
        model: "gpt-5-codex",
        approvalMode: "auto",
        bridge: BRIDGE,
        reasoningEffort: "high",
      }),
    ).toEqual([
      "exec", "--json", "--skip-git-repo-check",
      "--model", "gpt-5-codex",
      "--sandbox", "workspace-write",
      "-c", `mcp_servers.topics.command="/usr/local/bin/bun"`,
      "-c", `mcp_servers.topics.args=["/srv/topics/mcp.ts","--session","topic:7"]`,
      "-c", "mcp_servers.topics.tool_timeout_sec=2147483",
      "-c", `model_reasoning_effort="high"`,
    ]);
  });

  test("`full-access` scambia la sandbox col bypass, e SOLO quello esatto", () => {
    expect(buildCodexArgs({ approvalMode: "full-access" })).toContain("--dangerously-bypass-approvals-and-sandbox");
    // Un valore scritto male non deve poter concedere l'accesso pieno…
    expect(buildCodexArgs({ approvalMode: "full_access" })).toContain("--sandbox");
    // …né toglierlo: assente = sandbox, che è il ripiego prudente.
    expect(buildCodexArgs({})).toEqual(["exec", "--json", "--skip-git-repo-check", "--sandbox", "workspace-write"]);
  });

  test("una sessione stretta puo' imporre read-only senza ereditare il bypass", () => {
    const args = buildCodexArgs({ approvalMode: null, sandbox: "read-only" });
    expect(args).toContain("--sandbox");
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  });

  test("un profilo stretto ignora config e regole utente, ma conserva il bridge esplicito", () => {
    const args = buildCodexArgs({ isolated: true, sandbox: "read-only", bridge: BRIDGE });
    expect(args).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules", "--sandbox", "read-only"]));
    expect(args.join(" ")).toContain("mcp_servers.topics.command");
  });

  test("senza modello NON si passa `--model`: la CLI pesca da config.toml", () => {
    // È l'unico modo perché funzionino gli account ChatGPT.
    expect(buildCodexArgs({ model: null })).not.toContain("--model");
  });

  test("i valori dei `-c` sono TOML valido (stringa e array di stringhe)", () => {
    const args = buildCodexArgs({ bridge: { command: 'c:\\bun.exe', args: ['a "b"'] } });
    const cmd = args[args.indexOf("-c") + 1]!;
    expect(cmd).toBe('mcp_servers.topics.command="c:\\\\bun.exe"');
    expect(args[args.indexOf("-c", args.indexOf("-c") + 1) + 1]).toBe('mcp_servers.topics.args=["a \\"b\\""]');
  });

  test("one-shot: `--json`, so the answer carries its usage", () => {
    expect(buildCodexOneshotArgs({ model: "gpt-5" })).toEqual(["exec", "--json", "--model", "gpt-5"]);
    expect(buildCodexOneshotArgs({})).toEqual(["exec", "--json"]);
  });
});

describe("buildClaudeArgs: attribution off for card agents", () => {
  test("`--settings` carries an empty commit and PR attribution", () => {
    const args = buildClaudeArgs({ ...BASE, noAttribution: true });
    const i = args.indexOf("--settings");
    expect(i).toBeGreaterThan(-1);
    expect(JSON.parse(args[i + 1]).attribution).toEqual({ commit: "", pr: "" });
  });

  test("it rides the single `--settings` next to the other levers", () => {
    const args = buildClaudeArgs({ ...BASE, noAttribution: true, toolSearch: "1" });
    expect(args.filter((a) => a === "--settings")).toHaveLength(1);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(settings.env).toEqual({ ENABLE_TOOL_SEARCH: "1" });
    expect(settings.attribution).toEqual({ commit: "", pr: "" });
  });

  test("a chat (no flag) leaves the attribution to the user's settings", () => {
    const args = buildClaudeArgs({ ...BASE });
    expect(args).not.toContain("--settings");
  });
});

describe("buildClaudeArgs — compattazione a 200k per le sessioni autonome", () => {
  const envOf = (args: string[]) => {
    const i = args.indexOf("--settings");
    return i < 0 ? {} : (JSON.parse(args[i + 1]!).env ?? {});
  };

  test("una sessione autonoma porta CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000", () => {
    const args = buildClaudeArgs({ ...BASE, toolSearch: "1", autoCompactWindow: autonomousCompactWindow(true, {}) });
    expect(envOf(args).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
  });

  test("una chat interattiva non la porta", () => {
    const args = buildClaudeArgs({ ...BASE, toolSearch: "1", autoCompactWindow: autonomousCompactWindow(false, {}) });
    expect(envOf(args)).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  });

  test("TOPICS_AUTONOMOUS_COMPACT=off la spegne", () => {
    expect(autonomousCompactWindow(true, { TOPICS_AUTONOMOUS_COMPACT: "off" })).toBeNull();
  });

  test("da sola apre comunque un --settings", () => {
    expect(envOf(buildClaudeArgs({ ...BASE, autoCompactWindow: 200_000 })).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
  });
});
