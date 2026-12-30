/**
 * What runs once the server listens: the banner, the daemon state, the orphan census and the planner stats.
 */
import { join } from "node:path";
import { whenResumeAllowed } from "../lib/resume-gate";
import { refreshPlannerStats } from "../db";
import { writeState } from "../services/daemon-state";
import { probePort, verdictMessage, realProbeDeps } from "../lib/port-squatter";
import { startMachineHealth } from "./machine-health";
import { startTopicsCheck } from "../services/topics-check";
import { runStayLocalSweep } from "../services/stay-local-sweep";
import { createCures, cureDepsOf } from "../services/topics-check-cures";
import { nodeWorktreeFreeGb } from "../services/worktree-root";
import { startTopicsCheckDaily } from "../services/topics-check-daily";
import { startMemoryWatch } from "../services/memory-footprint-watch";
import { startMediaCleanup } from "../services/media-cleanup-service";
import { startTempHygiene } from "../services/temp-hygiene-service";
import { startBacklogTriage } from "../services/backlog-triage";
import { startModelFollow } from "../services/model-follow-wiring";
import { startQuotaSampler } from "../usage/quota-sampler";
import { createOrphanCensusRunner } from "../services/orphan-census";
import { listTerminalSessionSnapshot, parkOrphanSessions } from "../routes/terminal";
import { startExternalLimitResume } from "./external-limit-resume";
import { startProjectQuotaSweep } from "./project-quota-sweep-start";
import { bootProductionRelease } from "./production-release-wiring";
import { startProcessReaper } from "../services/process-reaper";
import { parseProcessReaperSettings } from "../lib/process-reaper";
import { getAppSettings } from "../services/app-settings";
import { listRunningScriptPids } from "../routes/processes-snapshot";
import { getFleetSessionRefs } from "../routes/terminal-queries";
import { getListeningPorts } from "../lib/listening-ports";
import { quietSkip } from "../lib/quiet-mode";
import { startChatLeftoverSweep } from "./chat-leftovers-wiring";
import { spareFromChatStop } from "../lib/chat-processes";
import { listRunningScriptPids } from "../routes/processes-snapshot";
import { pinMissedWaits } from "../services/declared-wait";
import { listOpenQuestions } from "../services/open-questions";
import { nativeDetachedEnabled, nativeTurnsInServer } from "../providers/native/detached-turn";
import { BROKER_OFF_MESSAGE, bootTurnHost } from "../providers/native/turn-host-binary";
import type { AfterRelay } from "./scope";

export function bootPostListen(scope: AfterRelay) {
  const { browserService, ctx, diskMap, diskSpace, dispatcherSvc, memSignal, taskDispatcher, publicPort, tlsCert, useTls } = scope;
  const proto = useTls ? "https" : "http";

  const wsProto = useTls ? "wss" : "ws";

  console.log(`🚀 Topics App running at ${proto}://localhost:${publicPort}`);

  console.log(`📡 WebSocket available at ${wsProto}://localhost:${publicPort}/ws`);

  if (useTls) console.log(`🔒 TLS enabled (cert: ${tlsCert})`);

  console.log(`🌐 BrowserService available (lazy Chromium, WebSocket at /ws/browser/:id)`);


  // Phase B · DAEMON-01: finalise state file once Bun.serve owns a port.
  // `server.port` reflects the *actual* port (Bun resolves 0 → ephemeral).
  const daemonState = writeState(publicPort);

  // Before anything that can start a turn: a turn that finds no binary waits for the build this starts.
  if (nativeDetachedEnabled()) void bootTurnHost();
  else if (!nativeTurnsInServer()) console.error(`[turn-host] NATIVE TURNS CANNOT START, every one will fail in its chat. ${BROKER_OFF_MESSAGE}`);

  // A report saved just before a restart still gets its question pinned (OPENQ-14).
  if (!quietSkip("pinning missed waits (open questions)")) {
    try {
      for (const topicId of pinMissedWaits(ctx.db)) {
        scope.broadcastToAll({ type: "open-questions:updated", topicId, questions: listOpenQuestions(ctx.db, topicId) });
      }
    } catch (err) {
      console.warn("[open-questions] missed waits not pinned at boot:", err);
    }
  }

  // The release after a land: its hook, and the end of one a restart interrupted.
  // Quiet mode publishes nothing: a copy's settings still name the real production checkout.
  if (!quietSkip("production release")) void bootProductionRelease(scope);

  console.log(`[Daemon] state written → pid=${daemonState.pid} port=${daemonState.port}`);


  // CHI RISPONDE DAVVERO SULLA NOSTRA PORTA.
  //
  // Il 2026-08-20 un server di un altro progetto, avviato a mano con PORT=3333,
  // si era legato a `127.0.0.1:3333` mentre noi ascoltiamo su `*:3333` (IPv6).
  // Il kernel consegna al binding piu' SPECIFICO, quindi ogni connessione
  // dell'app finiva a lui: la porta rispondeva 200 con l'HTML di un altro
  // progetto e in HTTPS moriva con `tlsv1 alert protocol version`. Per NOVE ORE,
  // e il sintomo a schermo era «ci mette un sacco a connettersi» piu' una
  // finestra che non si aggiornava piu'.
  //
  // Il lock singleton non poteva prenderlo: protegge da un secondo TOPICS, e
  // quel processo non era Topics. `reusePort: false` nemmeno: non c'era
  // collisione da rifiutare, perche' i due binding sono legittimi e coesistono.
  //
  // La sonda chiede alla propria porta se chi risponde siamo noi, e se non lo
  // siamo lo DICE col pid e col comando. Non uccide niente: quel processo e' di
  // qualcun altro. Vedi `server/lib/port-squatter.ts`.
  setTimeout(() => {
    const porta = publicPort;
    void probePort(porta, realProbeDeps(process.pid))
      .then((esito) => { const msg = verdictMessage(porta, esito); if (msg) console.warn(msg); })
      .catch(() => { /* una sonda che fallisce non deve disturbare il boot */ });
  }, 2000).unref?.();


  // Phase 30 BROWSER-CHAT-01 — restore browser contexts in background.
  // Fire-and-forget: never blocks server startup. Errors are logged but
  // never thrown (matches restoreAllContexts contract).
  browserService.restoreAllContexts(Object.values(ctx.loadTopics({ archived: false }).topics))
    .then(r => console.log(`[server] browser restore: ${r.restored} restored, ${r.failed} failed`))
    .catch(err => console.warn(`[server] browser restore failed (non-fatal):`, err.message));


  // Sessioni orfane: censimento e PARCHEGGIO (task `90762124`).
  //
  // Esistono sessioni claude-code vive che nessuna struttura di `ui_state`
  // referenzia — né il pane store, né un layout di progetto, né le pane di
  // progetto, né una tab standalone. Nessuna finestra le mostra, quindi non
  // esiste un gesto umano per chiuderle: restano finché non le si cancella a mano
  // o non si riavvia il server, e nel frattempo consumano.
  //
  // Il censimento ha girato in SOLA LETTURA prima di poter agire, ed era il punto:
  // «non referenziata» attraversa quattro strutture, e un falso positivo spegne
  // una sessione che qualcuno stava usando. Sessantotto giri fra il 04/08 e il
  // 10/08 non hanno mai nominato una sessione. Prova pulita, ma sottile: il roster
  // non ha mai avuto più di UNA sessione viva alla volta, quindi la scarsità dei
  // falsi positivi dice poco. Per questo l'azione non si fida di un censimento
  // solo — vedi `lib/orphan-park-policy.ts`, che pretende DUE avvistamenti
  // consecutivi e si rifiuta di agire se `ui_state` non ha restituito righe.
  //
  // E l'azione è il PARCHEGGIO, non la cancellazione: muore la PTY, la riga resta
  // `dormant`, `--resume` la riporta dov'era con lo scrollback. Un falso positivo
  // su un parcheggio costa un click, su una `DELETE` costa una conversazione.
  // `parkOrphanSessions` passa poi dagli stessi cancelli del giro di inattività
  // (`decidePark`): «orfana» non sa niente di un turno in corso.
  //
  // Il ritardo serve, e 90 secondi NON bastavano: le sessioni di terminale non
  // vengono ripristinate all'avvio, ma quando un client si attacca. Misurato il
  // 04/08 sul server vivo, il primo giro riportava «0 sessioni esaminate» — vero
  // e inutile. A quindici minuti l'app ha attaccato le sue pane e il censimento
  // guarda qualcosa. Poi ogni sei ore: è anche la distanza fra i due avvistamenti
  // che servono per parcheggiare, cioè un'orfana vera muore dopo mezza giornata di
  // conferme e una pane appena creata non rischia niente.
  const ORPHAN_CENSUS_DELAY_MS = 15 * 60_000;

  const ORPHAN_CENSUS_EVERY_MS = 6 * 60 * 60_000;

  // Quanto dev'essere muta la PTY. Non è ridondante con «nessuna interfaccia la
  // mostra»: il registro delle pane non sa se la sessione sta scrivendo ADESSO.
  const ORPHAN_PARK_IDLE_MS = 30 * 60_000;

  // Acceso di serie, spegnibile con `TOPICS_ORPHAN_PARK=0`. Al contrario del
  // parcheggio per inattività — spento di default perché una sessione parcheggiata
  // mostra «Sessione scaduta» finché la sua pane non la rianima — qui quella
  // ragione non esiste: un'orfana non ha una pane che possa mostrare alcunché.
  const ORPHAN_PARK_ENABLED = (process.env.TOPICS_ORPHAN_PARK ?? "1").trim() !== "0";

  // La catena vive in `services/orphan-census.ts` (dove un test la monta identica
  // a questa); qui restano solo le dipendenze vere e i timer.
  const orphanCensusRunner = createOrphanCensusRunner({
    listSessions: () => listTerminalSessionSnapshot(),
    listUiStateValues: () =>
      (ctx.db.query("SELECT value FROM ui_state").all() as Array<{ value?: string }>)
        .map((row) => row.value ?? "")
        .filter(Boolean),
    park: (ids) => { parkOrphanSessions(ids, ORPHAN_PARK_IDLE_MS); },
    enabled: ORPHAN_PARK_ENABLED,
  });

  function runOrphanCensus(): void {
    try {
      orphanCensusRunner();
    } catch (err) {
      // Un censimento che non riesce non deve mai essere un problema del server:
      // non serve a farlo funzionare, serve a farci sapere una cosa. E un giro
      // fallito non lascia conferme: la memoria del giro precedente resta com'era,
      // quindi mezza lettura non può diventare un permesso.
      console.warn("[orphan-census] salto questo giro:", (err as Error).message);
    }
  }

  setTimeout(() => {
    runOrphanCensus();
    setInterval(runOrphanCensus, ORPHAN_CENSUS_EVERY_MS).unref?.();
  }, ORPHAN_CENSUS_DELAY_MS).unref?.();


  // Planner statistics for `tasks` (see refreshPlannerStats): a minute after boot,
  // so the ~4 ms write is not on the path to the first 200, then once a day.
  function runPlannerStats(): void {
    try {
      refreshPlannerStats(ctx.db);
    } catch (err) {
      // Without fresh stats the queries stay correct, only slower: skip the round.
      console.warn("[db] ANALYZE tasks skipped:", (err as Error).message);
    }
  }

  setTimeout(() => {
    runPlannerStats();
    setInterval(runPlannerStats, 24 * 60 * 60_000).unref?.();
  }, 60_000).unref?.();

  // The opt-in reaper of leftover and runaway processes, every 5 minutes. Off
  // unless turned on in Settings; the settings are read on every pass, so the
  // switch works without a restart. Topics' own trees are always shielded.
  // It signals processes outside this one, so quiet mode keeps it off.
  if (!quietSkip("process reaper (signals leftover processes)")) startProcessReaper({
    settings: () => parseProcessReaperSettings(getAppSettings().processReaper),
    trackedPids: () => [...listRunningScriptPids(), ...getFleetSessionRefs().map((r) => r.pid)],
    protectedPorts: () => [publicPort],
    listeners: () => getListeningPorts(),
  });

  // Project daily limits: opens pauses and tells every window, the bell and the owner channel.
  if (!quietSkip("project quota sweep (owner alerts)")) startProjectQuotaSweep(ctx, `${proto}://localhost:${publicPort}`);

  // Machines' health for the tray: security probes, CPU and memory, cards of today.
  // Nodes over HTTP, ssh servers and the GitHub dependency audit: all outside.
  if (!quietSkip("machine health and dependency audit")) startMachineHealth(ctx);

  // Self-check round: three voices in hours lost, every 5 minutes, no model calls.
  const cures = createCures(cureDepsOf(ctx.db, dispatcherSvc, taskDispatcher, { heldMemory: () => memSignal.held(), diskGB: () => nodeWorktreeFreeGb(ctx) }));
  // The cures change real cards: the e2e server keeps them off.
  // Off in quiet mode: the round pings the dead man's switch URL, and a copy pinging it hides a dead primary.
  if (!quietSkip("self-check round (dead man's switch ping)")) startTopicsCheck(ctx.db, (sample, s) => {
    if (process.env.TOPICS_E2E === "1") return [];
    // The "this Mac only" sweep is a step of the same round: a pin born after boot is judged within minutes.
    try {
      runStayLocalSweep(ctx.db, { onCleared: (id) => { const t = dispatcherSvc.get(id)?.task; if (t) taskDispatcher.emitTask(t); } });
    } catch (err) {
      console.warn("[topics-check] stay-local sweep failed:", err instanceof Error ? err.message : err);
    }
    return cures.run(sample, s.thresholds, s.investigation);
  });
  // Once a day, one model reading of what the counts cannot see; independent of the round above, and off in the
  // e2e server, where the call would be paid.
  if (process.env.TOPICS_E2E !== "1") {
    // Both spend tokens and write: never on a quiet copy, and with the lease configured only on the server
    // holding it, as the resume of cut turns (MACHINE-27); a secondary that acquires it starts them then.
    whenResumeAllowed("daily self-check model reading", () => startTopicsCheckDaily(ctx.db, (inv, title, body) => cures.openDaily(inv, title, body), (inv, f) => cures.openPerf(inv, f)));
    // Backlog triage: off per board by default; the model call is paid, so the e2e server skips it.
    whenResumeAllowed("backlog triage (model call)", () => startBacklogTriage(ctx.db, dispatcherSvc));
    // Saved model choices follow the successor model (MSEL-14): it writes rows and probes the API, so primary only.
    whenResumeAllowed("saved models follow the successor", () => startModelFollow({
      db: ctx.db,
      inFlightSessionKeys: () => [...scope.activeStreams.keys(), ...scope.turnLedger.snapshot().open.map((t) => t.sessionKey)],
      getTopicById: (id) => ctx.getTopicById(id),
      broadcastToAll: (m) => scope.broadcastToAll(m),
      announceTask: (id) => { const t = dispatcherSvc.get(id)?.task; if (t) taskDispatcher.emitTask(t); },
      announceBoard: (projectId) => scope.broadcastToAll({ type: "board:settings", projectId, settings: dispatcherSvc.getBoardSettings(projectId) }),
    }));
    // Hourly memory reading of the live install: one line an hour, one card over the threshold.
    startMemoryWatch(dispatcherSvc, (t) => taskDispatcher.emitTask(t));
  }

  spareFromChatStop(listRunningScriptPids);
  // What a stopped chat left listening, unused for 12 hours, is closed with a line in the chat.
  if (process.env.TOPICS_E2E !== "1" && !quietSkip("closing previews left by chats")) {
    startChatLeftoverSweep(ctx, (sk) => scope.activeStreams.has(sk) || scope.turnLedger.isOpen(sk));
  }

  // Standing attachments cleanup: does nothing until the rule is turned on in Settings; useless files go to the Trash.
  if (process.env.TOPICS_E2E !== "1") {
    startMediaCleanup(ctx.db, { mediaDir: join(ctx.APP_DATA_DIR, "media"), uploadsDir: ctx.UPLOADS_DIR, dataDir: ctx.APP_DATA_DIR });
    startTempHygiene(ctx.APP_DATA_DIR);
    diskSpace.start();
    diskMap.start();
  }

  // Terminal sessions stopped on the plan limit: resumed after the reset (opt-in, paid turns).
  startExternalLimitResume({ appDataDir: ctx.APP_DATA_DIR, knownSessionIds: () => scope.claudeSessionTracker.listSessions().map((x) => x.claudeSessionId) });

  // Quota history for the points count: without a writer the file never exists on a clean install (card 29aa4259).
  if (process.env.TOPICS_E2E !== "1" && !quietSkip("quota sampler (usage endpoint)")) startQuotaSampler();
}
