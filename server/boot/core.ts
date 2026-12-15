/**
 * Process-wide context: the app context, the turn ledger and the HTTP/WS client sets every later stage reads.
 */
import { join } from "path";
import type { ServerWebSocket } from "bun";
import type { WSData } from "../types";
import { createAppContext } from "../utils";
import { setUploadRootsProvider } from "../browser-tool-dispatcher";
import { uploadAllowedRoots, parseExtraRoots } from "../lib/upload-allowlist";
import { homedir } from "os";
import { initPrimaryRole, writeLocalMachineId } from "../lib/primary-role";
import { pairedNodesForHold, releaseBootHoldForLease, startBootHold, startLeaseBootHold } from "../lib/primary-boot-hold";
import { createPrimaryLeaseFromEnv } from "../lib/primary-lease";
import { LEASE_HOLDER_FILE, predecessorNonce, PROCESS_NONCE, recordLeaseHolder } from "../lib/primary-lease-instance";
import { createSecretStore } from "../lib/secret-store";
import { bootPrimaryChange, holdRetiredRole, restartThisServerSoon } from "../lib/primary-fence";
import { nodeForUrl, wireReplacedPrimary } from "../lib/primary-replaced";
import { replicaCommandsFromEnv, runReplicaCommand } from "../lib/primary-replica";
import { readNodeToken } from "../services/node-client";
import { isCloudBaseUrl } from "../providers/claude-cloud/node";
import type { BaseScope } from "./scope";
import type { PrimaryHoldStatus } from "../../shared/primary-hold";

export function bootCore(scope: BaseScope) {
  const { rootDir } = scope;
  // A primary switch finishes here, before the DB is opened: restore a shipped DB or set this one aside.
  bootPrimaryChange(rootDir);
  // Create app context (initializes SQLite database)
  const ctx = createAppContext(rootDir);
  // Who is the primary, read before any stage that would start work. A non-primary server keeps quiet.
  const primaryRole = initPrimaryRole({
    db: ctx.db,
    stateFile: join(ctx.APP_DATA_DIR, "primary-state.json"),
    localMachineId: () => ctx.machineStore.upsertLocal().id,
  });
  // node-pool reads this file instead of guessing the id from the hostname: it must be the id the role compares.
  writeLocalMachineId(ctx.APP_DATA_DIR, ctx.machineStore.upsertLocal().id);
  // A server that sent its switch commit stays a secondary, whatever its epoch file says.
  holdRetiredRole(primaryRole);
  // A node that claimed the primary while this server was off answers its calls with a newer epoch:
  // from that answer on this server writes nothing more (track T9). Only a node it paired and holds
  // a token for is believed. Until every one of them confirmed this epoch, writes wait, so a primary
  // back from a trip does not write first (`primary-boot-hold.ts`).
  const pairedNodes = () => pairedNodesForHold(
    ctx.machineStore.list(), ctx.machineStore.upsertLocal().id, (id) => readNodeToken(ctx.STATE_DIR, id), isCloudBaseUrl);
  wireReplacedPrimary({
    appDataDir: ctx.APP_DATA_DIR,
    role: primaryRole,
    machineFor: (url) => nodeForUrl(pairedNodes(), url),
    stopReplica: () => {
      const { stop } = replicaCommandsFromEnv();
      return stop ? runReplicaCommand("stop", stop, (line) => console.warn(line)) : null;
    },
    restart: restartThisServerSoon,
  });
  const broadcastHold = (hold: PrimaryHoldStatus) => {
    // At boot no socket is open yet: the interface reads the state with a GET when it connects.
    try { ctx.broadcastToAll({ type: "primary:hold", hold, payload_version: 1 }); } catch { /* no socket yet */ }
  };
  // With the primary lease configured (track T22) the boot waits for the lease, never for the nodes,
  // which may sleep. Without it, nothing below changes. From here on the role answers from the lease
  // (track T23): `isPrimary()` is the chosen machine AND a valid lease, and the lease moves the epoch.
  const chosenAtBoot = primaryRole.isPrimary();
  const localId = ctx.machineStore.upsertLocal().id;
  const holderFile = join(ctx.APP_DATA_DIR, LEASE_HOLDER_FILE);
  const primaryLease = chosenAtBoot
    ? createPrimaryLeaseFromEnv({
      machineId: localId,
      readSecret: (name) => createSecretStore({ stateDir: ctx.STATE_DIR }).read(name),
      predecessorNonce: predecessorNonce(holderFile),
      onAlarm: (alarm) => console.warn(`[primary-lease] ${alarm.message}`),
      onAcquired: (epoch) => {
        recordLeaseHolder(holderFile, PROCESS_NONCE);
        primaryRole.followLease({ epoch, machineId: localId });
        releaseBootHoldForLease();
      },
      onRetired: (by) => primaryRole.followLease({ epoch: by.epoch, machineId: by.machineId }),
    })
    : null;
  if (primaryLease) {
    primaryRole.attachLease(primaryLease);
    startLeaseBootHold({ role: primaryRole, onChange: broadcastHold, onReleasedByHand: () => primaryLease.writeAnyway() });
    primaryLease.start();
    console.log("[primary] waiting for the lease on the store before writing (the banner, POST /api/machines/primary-hold/release or bun run primary release end the wait by hand)");
  } else if (chosenAtBoot && primaryRole.epoch() > 0 && pairedNodes().length > 0) {
    startBootHold({
      role: primaryRole,
      pairedNodes,
      nodeFor: (url) => nodeForUrl(pairedNodes(), url),
      onChange: broadcastHold,
    });
    console.log("[primary] waiting for every paired node to confirm this epoch before writing (the banner, POST /api/machines/primary-hold/release or bun run primary release end the wait by hand)");
  }
  if (!chosenAtBoot) {
    console.log(`[primary] this server is NOT the primary (epoch ${primaryRole.epoch()}): dispatcher, scheduled cards and hub reader stay off`);
  }

  // Always built by `createAppContext`; optional on the type only for test contexts.
  const turnLedger = ctx.turnLedger!;


  // Da dove `browser_upload` può leggere. Prima da nessun posto in particolare:
  // prendeva il path della tool-call e apriva il file, punto — quindi una chiamata
  // con un path sbagliato faceva leggere al server un file arbitrario dell'utente
  // e lo caricava su una pagina raggiungibile.
  //
  // Le radici sono quelle che hanno un senso per un upload: dove gli agenti
  // depositano i propri artefatti, la cartella uploads del server, e i progetti
  // REGISTRATI (che sono cartelle dichiarate dall'utente — così il caso d'uso vero,
  // caricare un documento del progetto su cui si lavora, continua a funzionare).
  // `TOPICS_UPLOAD_ROOTS` (separate da `:`) è la valvola esplicita per il resto.
  //
  // Ricalcolate a ogni chiamata: registrare un progetto nuovo deve bastare, senza
  // riavviare il server.
  setUploadRootsProvider(() =>
    uploadAllowedRoots({
      mediaDirs: [
        join(homedir(), ".topics/media"),
        join(homedir(), ".topics/workspace"),
        join(ctx.APP_DATA_DIR, "media"),
        join(ctx.APP_DATA_DIR, "workspace"),
      ],
      uploadsDir: ctx.UPLOADS_DIR,
      projectPaths: ctx.projectStore.list().map((p) => p.path).filter(Boolean),
      extraRoots: parseExtraRoots(process.env.TOPICS_UPLOAD_ROOTS),
    }),
  );

  const { PORT, PUBLIC_DIR, wsClients, broadcastToAll, broadcastToTopic, broadcast,
    loadTopics, loadUnread, saveUnread,
    activeStreams, getMessageById, getMimeType, logRequest, db } = ctx;


  // Phase 30 BROWSER-CHAT-03 — registry of active /ws/browser/:contextId
  // connections keyed by contextId. Multiple panels may watch the same context
  // (UI plus E2E spies); the broadcast iterates the whole set. Populated by the
  // websocket.open browser branch and cleaned by websocket.close.
  const browserWsClients = new Map<string, Set<ServerWebSocket<WSData>>>();


  // Make that registry observable on `/api/system/status`, next to `wsClients`.
  // Two numbers, because they fail apart: `sockets` stuck above zero with every
  // pane closed means a `close` handler did not run; `contexts` stuck with
  // `sockets` at zero means the empty-Set delete did not. Cheap - the Map holds
  // one entry per open pane, so this walk is a handful of iterations per poll.
  ctx.browserWsCounts = () => {
    let sockets = 0;
    for (const set of browserWsClients.values()) sockets += set.size;
    return { contexts: browserWsClients.size, sockets };
  };

  return { PORT, PUBLIC_DIR, activeStreams, broadcast, broadcastToAll, broadcastToTopic, browserWsClients, ctx, db, getMessageById, getMimeType, loadTopics, loadUnread, logRequest, saveUnread, turnLedger, wsClients };
}
