/**
 * Unit tests for the outbound WS message registry (v3 foundations WS-01
 * emit-side validation).
 *
 * Run with: `bun test tests/unit/ws-outbound-schema.test.ts`
  * @covers WIRE-07
 */
import { describe, expect, test } from 'bun:test';
import { HUB_LIVE_TOPICS } from '../../server/lib/hub-live';
import { CLOSE_WAIT_KINDS, type ClosePhase } from '../../shared/close-state';
import {
  validateOutbound,
  OUTBOUND_FRAME_CLASSES,
} from '../../shared/ws-outbound';

// The frame classes are a Record over every registered type, so their keys are the registry.
const REGISTERED_OUTBOUND_TYPES = Object.keys(OUTBOUND_FRAME_CLASSES).sort();

// ----- Registered types: round-trip valid payloads --------------------------

describe('validateOutbound — valid registered messages', () => {
  const validPayloads: Array<Record<string, unknown>> = [
    { type: 'connected', clientId: 'ws-abc' },
    { type: 'pong' },
    { type: 'dashboard:updated' },
    { type: 'memory:pressure', pressure: true },
    { type: 'stream:end', sessionKey: 'sk-1', messageId: 'm-1' },
    { type: 'stream:action', sessionKey: 'sk-1', topicId: 'topic-1', action: 'run' },
    { type: 'typing', topicId: 'topic-1', clientId: 'ws-1', text: 'hello' },
    { type: 'typing', topicId: 'topic-1', clientId: 'ws-1', text: '' },
    { type: 'drag:start', topicId: 'topic-1', sourceWindowId: 'win-1' },
    { type: 'drag:end', topicId: 'topic-1', sourceWindowId: 'win-1' },
    { type: 'drag:accepted', topicId: 'topic-1', targetWindowId: 'win-2' },
    {
      type: 'drag:accepted',
      topicId: 'topic-1',
      targetWindowId: 'win-2',
      sourceWindowId: 'win-1',
    },
    {
      type: 'topic:switch',
      fromTopicId: 'topic-1',
      fromSessionKey: 'sk-1',
      toTopicId: 'topic-2',
      toSessionKey: 'sk-2',
    },
  ];

  for (const payload of validPayloads) {
    test(`validates ${payload.type as string}`, () => {
      expect(validateOutbound(payload).ok).toBe(true);
    });
  }
});

// ----- Registered types: rejection on bad payloads --------------------------

describe('validateOutbound — malformed registered messages', () => {
  test('rejects connected without clientId', () => {
    const r = validateOutbound({ type: 'connected' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('clientId');
  });

  test('rejects stream:end missing sessionKey', () => {
    const r = validateOutbound({ type: 'stream:end', messageId: 'm-1' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('sessionKey');
  });

  test('rejects stream:action with a word outside the vocabulary', () => {
    const r = validateOutbound({ type: 'stream:action', sessionKey: 'sk-1', topicId: 't', action: 'dance' });
    expect(r.ok).toBe(false);
  });

  test('rejects typing missing clientId', () => {
    const r = validateOutbound({ type: 'typing', topicId: 't', text: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('clientId');
  });

  test('rejects topic:switch missing toSessionKey', () => {
    const r = validateOutbound({ type: 'topic:switch', fromTopicId: 'a', toTopicId: 'b' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('toSessionKey');
  });

  test('rejects attention:updated whose history row has no id', () => {
    const r = validateOutbound({ ...attentionUpdatedWithHistory, history: { ...historyRow, id: undefined } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('history');
  });
});

// ----- attention:updated carries the log row its epoch wrote (tasks.md 6.2) --

const historyRow = {
  id: 'n-1', createdAt: '2026-10-05T10:00:00.000Z', kind: 'chat-message', title: 'Finished', body: '',
  targetKind: 'topic', targetId: 't-1', targetUrl: null, source: 'push', groupKey: 'topic:t-1', seenAt: null,
};
const attentionUpdatedWithHistory = {
  type: 'attention:updated',
  row: {
    subject: 'topic:t-1', state: 'finished', reason: null, outcome: 'done', detail: null,
    since: '2026-10-05T10:00:00.000Z', epoch: 1, seenEpoch: 0, lit: true, unread: 1,
    turnUnseen: true, lastTurnAt: '2026-10-05T10:00:00.000Z', background: [],
  },
  live: true,
  history: historyRow,
};

describe('validateOutbound — attention:updated history', () => {
  test('accepts the frame with the row it wrote', () => {
    expect(validateOutbound(attentionUpdatedWithHistory).ok).toBe(true);
  });
  test('attention:history carries a row with no subject, and refuses one without an id', () => {
    const systemRow = { ...historyRow, kind: 'system', targetKind: null, targetId: null, groupKey: 'system:restart-held' };
    expect(validateOutbound({ type: 'attention:history', row: systemRow }).ok).toBe(true);
    expect(validateOutbound({ type: 'attention:history', row: { ...systemRow, id: undefined } }).ok).toBe(false);
  });
  test('accepts the frame without one', () => {
    const { history: _history, ...plain } = attentionUpdatedWithHistory;
    expect(validateOutbound(plain).ok).toBe(true);
  });
});

// ----- Unmodeled types: passthrough -----------------------------------------

describe('validateOutbound — unmodeled types passthrough', () => {
  test('returns ok for types not in the registry', () => {
    // After the Day-3 expansion the registry covers virtually all emitted
    // outbound types. These synthetic placeholders exercise the
    // passthrough path for types that may appear in a future deploy
    // before the schema lands.
    expect(validateOutbound({ type: 'future.unknown.event' }).ok).toBe(true);
    expect(validateOutbound({ type: 'totally-new-event' }).ok).toBe(true);
  });

  test('a type not in registry passes even with extra/missing fields', () => {
    // The registry is opt-in; unmodeled types accept any shape until they
    // get a schema. Promote a type by adding to OUTBOUND_SCHEMAS — adding
    // a schema will start rejecting bad payloads without breaking other
    // types.
    expect(validateOutbound({ type: 'random-event', a: 1, b: 'x' }).ok).toBe(true);
  });
});

// ----- Hard-rejects: structural issues --------------------------------------

describe('validateOutbound — structural rejects', () => {
  test('rejects non-object', () => {
    expect(validateOutbound(null).ok).toBe(false);
    expect(validateOutbound(undefined).ok).toBe(false);
    expect(validateOutbound(42).ok).toBe(false);
    expect(validateOutbound('hello').ok).toBe(false);
  });

  test('rejects missing type field', () => {
    const r = validateOutbound({ data: {} });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('type');
  });

  test('rejects non-string type', () => {
    const r = validateOutbound({ type: 42 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('type');
  });
});

// ----- Registry contract guard ---------------------------------------------

describe('outbound registry contract', () => {
  test('REGISTERED_OUTBOUND_TYPES is the locked v3 v1 set', () => {
    // Adding a type to OUTBOUND_SCHEMAS requires updating this assertion.
    // That's intentional — it forces the PR author to acknowledge that
    // the outbound surface grew (and to document it in WS-PROTOCOL.md).
    //
    // 2026-08-05, −12 → tutta la famiglia `agent:*` / `agents:*`: profili,
    // assegnazioni, heartbeat, escalation e il roster di sessioni del gateway.
    // Un agente è il provider che hai scelto, non un personaggio con un nome, e
    // i sotto-agenti di un turno sono sessioni di terminale con un
    // `parentSessionKey` — viaggiano sui frame `terminal:*`.
    //
    // 2026-08-09, +1 → `task:awaiting-human`: un task che aspetta una persona.
    // Aggiunto da `e8cf7799` («L'attesa è un evento, non una colonna: il chip
    // persistito congelava il task») insieme al suo schema e ai suoi test, ma
    // senza il conteggio — e il conteggio è proprio ciò che obbliga a guardare
    // che la superficie in uscita è cresciuta. Guardato: è un evento, non uno
    // stato persistito, ed è per questo che viaggia come frame.
    //
    // 2026-07-30, +1 → `stream:usage`: il CONSUMO del turno mentre cresce.
    // Fratello di `stream:context` e distinto da lui apposta — quello è il
    // serbatoio (sale e SCENDE con le compattazioni), questo è la bolletta (solo
    // cresce). Prima i numeri di consumo arrivavano una volta sola, a turno
    // finito: in un turno agentico da otto tool call non si vedeva muovere
    // niente. Non si poteva allargare `stream:context` senza far dire a un
    // evento due cose che si muovono in verso opposto.
    expect(REGISTERED_OUTBOUND_TYPES).toEqual([
      'attention:history',
      'attention:init',
      'attention:updated',
      'auth:device-revoked',
      'auth:pair-requested',
      'auth:pair-resolved',
      'auth:shares-changed',
      'background:changed',
      'board:dispatch',
      'board:global-cap',
      'board:settings',
      'browser:close-pane',
      'browser:file-sheet',
      'browser:focus-pane',
      'browser:force-open',
      'browser:login-done',
      'browser:login-request',
      'browser:navigate',
      'browser:open-near-pane',
      'browser:open-task-tab',
      'channels:changed',
      'clear',
      'close-state:updated',
      'command-run:updated',
      'connected',
      'cron:updated',
      'dashboard:updated',
      'drag:accepted',
      'drag:end',
      'drag:start',
      'error',
      'files:changed',
      'gateway:status',
      'git:status',
      'goal:updated',
      'heat:state',
      'hub:live',
      'local-wait:changed',
      'machine:deleted',
      'machine:updated',
      'machine:upserted',
      'mail-wait:changed',
      'memory:pressure',
      'memory:updated',
      'message',
      'message:media',
      'message:new',
      'notice:ring',
      'notice:test',
      'open-project',
      'open-questions:updated',
      'open-tab',
      'pane:focus-suggest',
      'person-key:changed',
      'person-key:enroll-requested',
      'plan:comment',
      'plan:forecast',
      'pong',
      'presence:windows',
      'primary:hold',
      'project:archived',
      'project:deleted',
      'project:icon',
      'project:new',
      'project:quota',
      'project:updated',
      'provider:hold',
      'provider:usage',
      'providers:snapshot',
      'scripts:output',
      'scripts:updated',
      'server:restarting',
      'session:state',
      'sidebar-folders:updated',
      'stream:action',
      'stream:alive',
      'stream:catchup',
      'stream:command-answer',
      'stream:compaction',
      'stream:content_chunk',
      'stream:context',
      'stream:end',
      'stream:error',
      'stream:resumed',
      'stream:retry',
      'stream:slow',
      'stream:start',
      'stream:thinking_chunk',
      'stream:thinking_end',
      'stream:thinking_start',
      'stream:tool_call',
      'stream:tool_detail',
      // Un permesso non è una domanda: evento suo, e simmetrico —
      // `required` porta cosa si chiede, `resolved` cosa è stato deciso.
      // Senza il secondo, un client che riceveva solo `stream:tool_update`
      // (che porta il solo `partialResult`) vedeva sparire il pannello e
      // non sapeva COSA fosse stato deciso fino al reload.
      'stream:tool_permission_required',
      'stream:tool_permission_resolved',
      'stream:tool_result',
      'stream:tool_update',
      'stream:tool_usage',
      'stream:tool_user_input_required',
      'stream:usage',
      'swap-freeze:state',
      'task:awaiting-human',
      'task:created',
      'task:deleted',
      'task:parked',
      'task:review-ready',
      'task:unowned',
      'task:updated',
      'task:usage-live',
      'terminal:activity',
      'terminal:sessions',
      'topic:archived',
      'topic:created',
      'topic:deleted',
      'topic:switch',
      'topic:switch:complete',
      'topic:updated',
      'topics:reordered',
      'triage:updated',
      'turn:queued',
      'turn:snapshot',
      'turn:state',
      'typing',
      'ui-state:init',
      'ui-state:patch',
      'ui-state:updated',
      'ui:bundle-rev',
      'ui:bundle-updated',
      'welcome',
      'worktree:deleted',
      'worktree:new',
      'worktree:updated',
    ]);
  });

  // presence:windows joined the outbound registry in 724284d3 (cross-window
  // presence protocol), taking the count from 81 → 82; browser:close-pane
  // joined with the remote pane-close capability (PR #8), 82 → 83;
  // browser:focus-pane joined with the "manage any tab" capability, 83 → 84;
  // stream:context joined with the real-context ring (1b.5) — the honest
  // input+cache_read+cache_creation of the last call, finally on the wire
  // instead of dying inside the compaction backfill, 84 → 85.
  //
  // 85 → 101 (3.3): non tipi NUOVI, ma i 16 che il server emetteva già SENZA
  // schema — l'inventario dei punti di emissione li ha tirati fuori tutti in
  // una volta (board:*, task:*, browser:open-*, pane:focus-suggest,
  // machine:deleted, terminal:activity, stream:compaction, ui:bundle-*).
  // Da qui in poi il buco non si riapre: `ws-outbound-coverage.test.ts`
  // fallisce se un broadcast nuovo arriva senza il suo schema.
  //
  // 102 → 103: `goal:updated` (3.4). Il goal di una chat è l'unico stato che
  // l'envelope re-inietta a ogni turno: se la barra in cima alla chat non lo
  // seguisse dal vivo, due finestre sulla stessa topic mostrerebbero obiettivi
  // diversi mentre il modello ne vede uno solo.
  // 103 → 102: via `message:plan-status`. L'endpoint che lo emetteva
  // (`POST /api/topics/:id/messages/:msgId/plan-status`) non aveva un solo
  // consumatore — 0 client, 0 su 6293 messaggi con un `plan_status` scritto —
  // ed era il residuo di un'approvazione dei piani mai collegata: oggi il Plan
  // Mode passa da `opts.planMode` e l'approvazione la gestisce la CLI. La
  // COLONNA resta, perché è intrecciata in ogni CRUD dei messaggi.
  // 102 → 95: via sette schemi che NESSUNO mandava e NESSUNO ascoltava — i
  // quattro `chat:*` (created/updated/archived/deleted), `provider:current`,
  // `provider:changed` e `agent:status`. Un registro di protocollo che dichiara
  // messaggi inesistenti fa credere che una via di sincronizzazione ci sia; il
  // ciclo di vita delle chat passa da `topic:*`, che è vivo. Il test di
  // copertura difende il verso opposto (un broadcast senza schema), quindi
  // questi non erano difesi da niente.
  // 95 → 96: entra `task:parked`, il gemello di fallimento di
  // `task:review-ready`. Il park terminale (l'agente si arrende, il task NON
  // riparte da solo) era l'unico esito di un dispatch che non aveva un fronte:
  // il task restava fermo in silenzio finché non lo si andava a guardare.
  // 96 → 97: entra `stream:tool_usage`, il consumo attribuito alla SINGOLA
  // azione. `stream:context` racconta il serbatoio e `stream:usage` la bolletta
  // del turno intero: nessuno dei due sa dire quale tool call è costata. Ha
  // mittente (`server/routes/chat.ts`) e ascoltatore (`useChat`), quindi non è
  // un tipo dichiarativo — è il contratto di una via che esiste.
  // 85 → 86: entra `files:changed`, l'evento del watcher del filesystem di
  // progetto. Prima l'albero dei file era una FOTOGRAFIA: `loadFiles` girava al
  // montaggio, sul bottone Aggiorna, e dopo le mutazioni fatte dall'Explorer
  // stesso — quindi ogni file creato da un agente restava invisibile. E lo era
  // in modo visibilmente asimmetrico, perché nella stessa sidebar i numeri di
  // git si muovevano da soli: un watcher su `.git` c'era da sempre.
  // 86 → 89: entrano i tre `auth:*` dell'accoppiamento di un dispositivo —
  // `pair-requested` (un telefono bussa e mostra un codice), `pair-resolved`
  // (qualcuno da questa parte ha detto sì o no) e `device-revoked`. Sono
  // l'unico stato in cui la decisione sta su UNA macchina e l'effetto su
  // un'altra: senza un fronte, il dispositivo che chiede resta a fissare uno
  // schermo fermo finché non ricarica. Tutti e tre hanno mittente
  // (`server/routes/auth.ts`) e ascoltatore (`useWebSocket`) — verificato, non
  // sono tipi dichiarativi.
  // 89 → 90: entra `auth:shares-changed`, che chiude il buco lasciato dai tre
  // qui sopra. Quelli coprono l'ACCESSO (chi entra); questo copre le
  // CONCESSIONI (cosa vedi una volta dentro): finché non c'era, condividere una
  // scheda con un ospite non gli si vedeva arrivare — l'unico segnale che
  // `GuestView` ascoltava era un evento di pairing, quindi restava a guardare
  // un elenco vecchio finché non premeva Ricarica. Sembrava latenza, era un
  // canale mancante.
  //
  // Non porta la risorsa, ed è deliberato: sulla REVOCA la concessione non
  // esiste più, quindi un filtro per entità scarterebbe proprio il frame che
  // serve di più. Per lo stesso motivo viaggia MIRATO (`ctx.sendToDevice`) e
  // non in broadcast. Mittente `server/routes/auth.ts`, ascoltatore
  // `useWebSocket` → `GuestView`.
  // 93 → 95: entrano `notification:new` e `notification:seen`, i due fronti
  // della CRONOLOGIA delle notifiche (migration 101). Non sono un doppione dei
  // fronti che già esistono: `task:review-ready` & co. dicono «è successa una
  // cosa», questi dicono «è stata NOTIFICATA, ecco la riga e il conteggio».
  // Servono perché il contatore accanto a Topics è per definizione live, e
  // perché il «visto» è globale: guardare la lista su una finestra deve
  // spegnere il pallino sulle altre — senza un fronte ognuna resterebbe col suo
  // numero fino al ricaricamento. Mittente `server/routes/notifications.ts`,
  // ascoltatore `useNotificationHistory`.
  // 96 → 97: `provider:hold`, the plan's usage window spent (server/lib/provider-hold.ts):
  // sent on every change and on connect, so the status bar says until when.
  // 97 → 98: `provider:usage`, how full the plan's five-hour window is: the
  // hold only fires at the wall, this is the reading the status bar shows on
  // the way there and the dispatcher brakes on.
  // 98 → 99: `swap-freeze:state`, which agent trees are STOPPED right now
  // (SIGSTOP under sustained swap). The whole list on every change and on
  // connect, never a delta: it is the only source of the frost on the card, of
  // the snowflake on rows and tabs and of the ring on the pane, and a client
  // that missed one frame would keep a session frosted while it is running again.
  // 99 → 100: `stream:alive`, the stale-stream sweep asked a silent turn's child
  // and it answered: a window that had taken the turn for over lights it again.
  // 100 → 102: `turn:state` and `turn:snapshot`, the server's ledger of open
  // turns (server/lib/turn-ledger.ts): the turn queue drains on these.
  // 102 → 103: `background:changed`, a session's named background work changed
  // and every window refetches the status route instead of waiting its poll.
  // 103 -> 104: `project:icon`, a project's icon changed on disk (appeared,
  // changed, went away): every window swaps it without a reload. Sender
  // `server/services/project-icon-watch.ts`, listener `projectIconStore`.
  // 104 -> 105: `command-run:updated`, a run of a command from the chat (Run
  // under a code block) started or ended; the windows showing that reply read
  // its runs again. Owner-only. Sender `server/routes/processes.ts`, listener
  // `client/src/components/Chat/commandRunStore.ts`.
  // 105 -> 106: `stream:command-answer`, the CLI's own answer to a local
  // command (`/compact` failed, `/output-style`), shown as the chat's command
  // card and never saved (CMDUI-04). Sender `server/routes/chat.ts`, listener
  // `client/src/hooks/useChat.ts`.
  // 106 -> 108: `attention:init` and `attention:updated`, the attention state
  // of every chat, terminal and card, composed and written by ONE module on
  // the server (notifications-redesign). Owner-only (not in the guest
  // allowlist of `lib/grants.ts`). Sender `server/attention/store.ts`,
  // listener the client's attention store (tasks.md 3.1).
  // 108 -> 104: out go `unread:init`, `unread:updated`, `notification:new` and
  // `notification:seen` (notifications-redesign, tasks.md 6.2). Once a client
  // with the attention store shipped (Tauri v2.2.441), nothing read them but
  // the history's live row, which now travels in `attention:updated.history`.
  // A chat's unread is on its attention row; a row's seen dot is drawn from
  // the attention store.
  // 104 -> 105: `attention:history`, a history row no transition wrote (a
  // system notice, the log's public POST). Without it those rows reached the
  // «History» tab only at its next open, where `notification:new` had brought
  // them live. Owner-only. Sender `server/attention/store.ts`
  // (`recordHistoryRow`), listener `useNotificationHistory`.
  // 105 -> 106: `task:unowned`, the coordinator's event for a card nobody owns.
  // 106 -> 107: `task:ai-review`, the coordinator's event for a card in AI review.
  // 107 -> 108: `hub:live`, the usage hub's quotas, Mac and services pushed by
  // ONE server-side reader instead of every hub tab polling. Owner-only.
  // Sender `server/lib/hub-live.ts`, listener `client/src/state/hubLive.ts`.
  // 108 -> 107: `task:ai-review` goes out with the AI review column (the `armonia`
  // workflow preset was removed, nothing sent it any more).
  // 107 -> 108: `stream:action`, what a topic's agent is doing now, global and sent
  // only when it changes. Sender `server/lib/stream-action-feed.ts`, listener
  // `client/src/state/agentActions.ts`.
  // 108 -> 109: `browser:login-request`, an agent asks for a login tab to be raised
  // (optionally detached). Sender `server/routes/browser-login-request.ts`.
  // 109 -> 110: `primary:hold`, this server booted after a primary switch and
  // writes nothing until every paired node confirms. Sender
  // `server/lib/primary-boot-hold.ts`.
  // 110 -> 111: `mail-wait:changed`, a wait for a mail was made, withdrawn or answered.
  // 111 -> 112: `project:quota`, a project's pause opened or closed (USAGE-30);
  // every window shows or hides the strip. Sender `server/routes/projects.ts`.
  // 113 -> 112: `stream:reasoning_translation` was removed: the reasoning sentence
  // is translated only on request when a person opens the row (REST
  // `/api/reasoning/translate`), not pushed by the server any more (card 6c40f660).
  // 112 -> 113: `server:restarting`, the restart notice the connection alarm
  // names (CONNECTION-PROGRESS-01).
  // 113 -> 114: `person-key:changed`, the signing key registered for the person
  // changed (PERSON-SIG-04). Sender `server/lib/person-key-store.ts`.
  // 114 -> 115: `browser:login-done`, the wait on a detached login ended and the
  // topic goes back to the main window (card 92de2897). Sender
  // `server/routes/browser-login-request.ts`, listener `usePanelLifecycle`.
  // 115 -> 116: `open-questions:updated`, the list of questions an agent pinned above a chat.
  // 116 -> 117: `person-key:enroll-requested`, a new signing key waits for the paired phone to
  // approve its fingerprint (card b08e24b5). Sender `server/routes/person-key.ts`, listener `PersonKeyNotice.tsx`.
  // 117 -> 118: `open-tab`, a link the browser hands to the desktop app (OSLINK-02).
  // 118 -> 119: `notice:test`, a test notice a window draws and answers (NOTIF-ROUTE-03).
  // Sender `server/notices/test-notice.ts`, listener `useCompletionNotifier.tsx`.
  // 119 -> 120: `turn:queued`, a chat in line under the machine's turn ceiling (`server/services/turn-ceiling.ts`).
  // 120 -> 121: `close-state:updated`, can a chat be archived or what it waits for (CHAT-CLOSE-02).
  // Sender `server/close-state/service.ts`, listener `client/src/state/closeStates.ts`.
  // 121 -> 122: `plan:forecast`, a big card's forecast changed (KANBAN-PLAN-FORECAST-01).
  // Sender `server/boot/plan-forecast.ts`; the listener arrives with the screen (card 913d0259).
  // 122 -> 123: `browser:file-sheet`, an agent-owned chat's page filed in a
  // chat window (TOPIC-BROWSER-06).
  // 123 -> 124: `heat:state`, the computer's heat reading and what Topics slows for it (`server/services/machine-heat.ts`).
  // 124 -> 125: `channels:changed`, a channel linked to a project moved (CHANNEL-ROW-02).
  // Sender `server/lib/channel-live.ts`, listener `client/src/state/channelColumn.ts`.
  // 125 -> 126: `local-wait:changed`, a wait for a file, a process or a launchd job changed (card e502d020).
  // 126 -> 127: `triage:updated`, a placement decision was made or changed (sent by the Rust server, `shared/triage.ts`).
  // 127 -> 128: `sidebar-folders:updated`, the sidebar's folders changed (TOPIC-FOLDER-03).
  // 128 -> 129: `topic:deleted`, a chat deleted forever leaves every window (CHAT-DELETE-01).
  // 129 -> 130: `plan:comment`, a comment on a version (`server/routes/plan.ts`).
  // 130 -> 131: `notice:ring`, an unanswered «decide» sounds again (NOTIF-ROUTE-07).
  // Sender `server/notices/decide-reminder.ts`, listener `useCompletionNotifier.tsx`.
  test('all 131 v3 outbound types are present', () => {
    expect(REGISTERED_OUTBOUND_TYPES.length).toBe(131);
  });
});

describe('validateOutbound — final 100% coverage cluster', () => {

  test('provider:current/changed minimal payload', () => {
    expect(validateOutbound({ type: 'provider:current' }).ok).toBe(true);
    expect(validateOutbound({ type: 'provider:changed', name: 'claude' }).ok).toBe(true);
  });

  test('git:status minimal payload (passthrough)', () => {
    expect(validateOutbound({ type: 'git:status' }).ok).toBe(true);
    expect(validateOutbound({
      type: 'git:status', projectId: 'p-1', dirty: true,
    }).ok).toBe(true);
  });
});

// ----- Day-3 additions: approval + stream + message + misc ---------------
//
// Il cluster `agent:*` / `agents:*` non c'è più: profili, assegnazioni,
// heartbeat e il roster di sessioni del gateway sono usciti dal registro
// insieme alle loro pane (vedi la lista bloccata qui sopra).

describe('validateOutbound — stream cluster', () => {
  test('stream:start requires sessionKey + messageId', () => {
    expect(validateOutbound({
      type: 'stream:start', sessionKey: 'sk', messageId: 'm-1',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'stream:start', sessionKey: 'sk', messageId: 'm-1', topicId: 't-1',
    }).ok).toBe(true);
  });

  test('stream:content_chunk requires content string', () => {
    expect(validateOutbound({
      type: 'stream:content_chunk', sessionKey: 'sk', content: 'hi',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'stream:content_chunk', sessionKey: 'sk', content: 42,
    }).ok).toBe(false);
  });

  test('stream:error requires error string', () => {
    expect(validateOutbound({
      type: 'stream:error', sessionKey: 'sk', error: 'boom',
    }).ok).toBe(true);
  });

  test('stream:tool_call requires toolCall.id', () => {
    expect(validateOutbound({
      type: 'stream:tool_call', sessionKey: 'sk',
      toolCall: { id: 'tc-1', name: 'Bash', args: {} },
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'stream:tool_call', sessionKey: 'sk',
      toolCall: { name: 'Bash' }, // missing id
    }).ok).toBe(false);
  });

  test('stream:thinking_start/end accepts minimal payload', () => {
    expect(validateOutbound({ type: 'stream:thinking_start', sessionKey: 'sk' }).ok).toBe(true);
    expect(validateOutbound({ type: 'stream:thinking_end', sessionKey: 'sk' }).ok).toBe(true);
  });

  test('stream:tool_user_input_required accepts minimal payload', () => {
    expect(validateOutbound({
      type: 'stream:tool_user_input_required', sessionKey: 'sk',
    }).ok).toBe(true);
  });
});

describe('validateOutbound — message cluster', () => {
  test('message (legacy) requires message.id', () => {
    expect(validateOutbound({
      type: 'message', sessionKey: 'sk',
      message: { id: 'm-1', role: 'assistant', content: 'hi' },
    }).ok).toBe(true);
  });

  test('message:new requires sessionKey, role, messageId, content', () => {
    expect(validateOutbound({
      type: 'message:new', sessionKey: 'sk', topicId: 't-1', role: 'assistant',
      messageId: 'm-1', content: 'hello',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'message:new', sessionKey: 'sk', role: 'user', messageId: 'm-1',
      content: 'hi', // topicId optional, preview optional
    }).ok).toBe(true);
  });

  test('message:media accepts arbitrary media field', () => {
    expect(validateOutbound({
      type: 'message:media', sessionKey: 'sk', media: ['url1', 'url2'],
    }).ok).toBe(true);
  });
});

describe('validateOutbound — misc domain (browser/cron/machine/memory/open-project/etc)', () => {
  test('browser:navigate requires topicId + url', () => {
    expect(validateOutbound({
      type: 'browser:navigate', topicId: 't-1', url: 'https://x',
    }).ok).toBe(true);
    expect(validateOutbound({ type: 'browser:navigate', topicId: 't-1' }).ok).toBe(false);
  });

  test('clear is minimal', () => {
    expect(validateOutbound({ type: 'clear' }).ok).toBe(true);
  });

  test('cron:updated requires jobs array', () => {
    expect(validateOutbound({ type: 'cron:updated', jobs: [] }).ok).toBe(true);
    expect(validateOutbound({ type: 'cron:updated' }).ok).toBe(false);
  });

  test('hub:live requires a known topic and a timestamp', () => {
    expect(validateOutbound({ type: 'hub:live', topic: 'pace', data: [], at: 1 }).ok).toBe(true);
    expect(validateOutbound({ type: 'hub:live', topic: 'mac', error: 'hub down', at: 1 }).ok).toBe(true);
    expect(validateOutbound({ type: 'hub:live', topic: 'board', data: [], at: 1 }).ok).toBe(false);
    expect(validateOutbound({ type: 'hub:live', topic: 'pace', data: [] }).ok).toBe(false);
  });

  test('hub:live accepts every topic the server reader sends', () => {
    for (const topic of HUB_LIVE_TOPICS) {
      expect(validateOutbound({ type: 'hub:live', topic, data: {}, at: 1 }).ok).toBe(true);
    }
  });

  test('machine:upserted/updated require machine.id', () => {
    expect(validateOutbound({
      type: 'machine:upserted', machine: { id: 'm-1', name: 'mbp' },
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'machine:updated', machine: { id: 'm-1', last_seen: '2026' },
    }).ok).toBe(true);
  });

  test('memory:updated requires scope', () => {
    expect(validateOutbound({ type: 'memory:updated', scope: 'global' }).ok).toBe(true);
    expect(validateOutbound({
      type: 'memory:updated', scope: 'topic', topicId: 't-1',
    }).ok).toBe(true);
    expect(validateOutbound({ type: 'memory:updated' }).ok).toBe(false);
  });

  test('open-project requires projectPath', () => {
    expect(validateOutbound({ type: 'open-project', projectPath: '/Users/me/proj' }).ok).toBe(true);
    expect(validateOutbound({ type: 'open-project' }).ok).toBe(false);
  });

  test('topics:reordered requires order array of strings', () => {
    expect(validateOutbound({
      type: 'topics:reordered', order: ['t-1', 't-2'],
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'topics:reordered', order: [1, 2],
    }).ok).toBe(false);
  });


  test('ui-state:init accepts data + optional meta', () => {
    expect(validateOutbound({
      type: 'ui-state:init', data: { keys: {} }, meta: { server_seq: 1 },
    }).ok).toBe(true);
    expect(validateOutbound({ type: 'ui-state:init', data: {} }).ok).toBe(true);
  });

  test('welcome (outbound echo) requires all fields', () => {
    expect(validateOutbound({
      type: 'welcome',
      serverVersion: '1.0.0', protocolVersion: 1,
      capabilities: ['ws-validation-v1'], serverTime: 1700000000000,
      clientId: 'ws-abc',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'welcome', serverVersion: '1.0', protocolVersion: 1.5,
      capabilities: [], serverTime: 0, clientId: '',
    }).ok).toBe(false); // protocolVersion must be integer
  });
});

// ----- New schema coverage (clusters added 2026-05-13) ---------------------

describe('validateOutbound — topic cluster', () => {
  test('topic:created with id-bearing topic', () => {
    expect(validateOutbound({
      type: 'topic:created',
      topic: { id: 'topic-1', sessionKey: 'topic:abc', color: '#5865f2' },
    }).ok).toBe(true);
  });

  test('topic:updated with topic', () => {
    expect(validateOutbound({
      type: 'topic:updated',
      topic: { id: 'topic-1', sessionKey: 'topic:abc' },
    }).ok).toBe(true);
  });

  test('topic:archived requires topic.id', () => {
    expect(validateOutbound({
      type: 'topic:archived',
      topic: { color: '#fff' },
    }).ok).toBe(false);
  });

  test('topic:switch:complete passthrough', () => {
    expect(validateOutbound({ type: 'topic:switch:complete', anyField: 1 }).ok).toBe(true);
  });
});

describe('validateOutbound — worktree cluster', () => {
  test('worktree:new + payload_version', () => {
    expect(validateOutbound({
      type: 'worktree:new',
      worktree: { id: 'wt-1', name: 'foo', branch: 'feat' },
      payload_version: 1,
    }).ok).toBe(true);
  });

  test('worktree:updated tolerates payload_version absent', () => {
    expect(validateOutbound({
      type: 'worktree:updated',
      worktree: { id: 'wt-1', status: 'ready' },
    }).ok).toBe(true);
  });

  test('worktree:deleted accepts minimal payload', () => {
    expect(validateOutbound({
      type: 'worktree:deleted',
      worktree: { id: 'wt-1' },
    }).ok).toBe(true);
  });
});

describe('validateOutbound — ui-state cluster', () => {
  test('ui-state:updated with all canonical fields', () => {
    expect(validateOutbound({
      type: 'ui-state:updated',
      key: 'window-1',
      value: { panes: [] },
      payload_version: 2,
      server_seq: 42,
      sourceClientId: 'ws-abc',
    }).ok).toBe(true);
  });

  test('ui-state:patch with entries array', () => {
    expect(validateOutbound({
      type: 'ui-state:patch',
      sourceClientId: 'ws-abc',
      entries: [{ key: 'k', op: 'set', value: 1 }],
    }).ok).toBe(true);
  });

  test('ui-state:updated rejects missing key', () => {
    expect(validateOutbound({ type: 'ui-state:updated', value: 1 }).ok).toBe(false);
  });
});

describe('validateOutbound — project + provider + error', () => {
  test('project:icon carries the path and the new version, null when the icon went away', () => {
    expect(validateOutbound({ type: 'project:icon', path: '/p', version: 'abc123' }).ok).toBe(true);
    expect(validateOutbound({ type: 'project:icon', path: '/p', version: null }).ok).toBe(true);
    expect(validateOutbound({ type: 'project:icon', version: 'abc123' }).ok).toBe(false);
  });

  test('project:new with payload_version', () => {
    expect(validateOutbound({
      type: 'project:new',
      project: { id: 'p-1', name: 'Demo' },
      payload_version: 1,
    }).ok).toBe(true);
  });

  test('providers:snapshot with arbitrary snapshot shape', () => {
    expect(validateOutbound({
      type: 'providers:snapshot',
      snapshot: { current: 'claude', list: ['claude', 'openai'] },
    }).ok).toBe(true);
  });

  test('error envelope requires message', () => {
    expect(validateOutbound({ type: 'error', message: 'failed' }).ok).toBe(true);
    expect(validateOutbound({ type: 'error' }).ok).toBe(false);
  });

  test('stream:catchup minimal payload', () => {
    expect(validateOutbound({
      type: 'stream:catchup',
      sessionKey: 'sk-1',
      messageId: 'm-1',
    }).ok).toBe(true);
  });

  test('stream:catchup wait fields: same shape as stream:retry plus `at`, and typed', () => {
    const base = { type: 'stream:catchup', sessionKey: 'sk-1', messageId: 'm-1' };
    expect(validateOutbound({
      ...base,
      retry: { attempt: 1, maxAttempts: 10, delayMs: 500, reason: 'network', at: 1 },
      slow: true,
    }).ok).toBe(true);
    // Not passthrough: a client computing the remaining delay from `at` and
    // `delayMs` must never receive a string there.
    expect(validateOutbound({
      ...base,
      retry: { attempt: '1', maxAttempts: 10, delayMs: 500, reason: 'network', at: 1 },
    }).ok).toBe(false);
    expect(validateOutbound({
      ...base,
      retry: { attempt: 1, maxAttempts: 10, delayMs: 500, reason: 'network' },
    }).ok).toBe(false);
    expect(validateOutbound({ ...base, slow: 'yes' }).ok).toBe(false);
  });
});

// ----- Tipi modellati nel giro 3.3 ------------------------------------------
//
// I payload qui sotto sono COPIATI dai punti di emissione reali (routes/tasks,
// routes/topics, routes/terminal, routes/chat, services/task-dispatcher,
// lib/dev-bundle-reload): se un giorno il server cambia forma senza aggiornare
// lo schema, uno di questi diventa rosso qui invece che in produzione.

describe('validateOutbound — board + task', () => {
  const task = {
    id: 't-1', projectId: 'p-1', text: 'Fai la cosa', status: 'review',
    priority: 0, kanbanOrder: 1, createdAt: '2026-07-28T10:00:00Z',
  };

  test('task:created / task:updated con la riga completa', () => {
    expect(validateOutbound({ type: 'task:created', projectId: 'p-1', task }).ok).toBe(true);
    expect(validateOutbound({ type: 'task:updated', projectId: 'p-1', task }).ok).toBe(true);
  });

  test('task:updated rifiuta un task senza status (la colonna kanban)', () => {
    expect(validateOutbound({
      type: 'task:updated', projectId: 'p-1', task: { id: 't-1', projectId: 'p-1' },
    }).ok).toBe(false);
  });

  test('task:deleted porta solo l’id', () => {
    expect(validateOutbound({ type: 'task:deleted', projectId: 'p-1', taskId: 't-1' }).ok).toBe(true);
  });

  test('task:review-ready con e senza reason', () => {
    expect(validateOutbound({
      type: 'task:review-ready', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'task:review-ready', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa',
      reason: 'agent_delivered',
    }).ok).toBe(true);
  });

  // Lo `state` è chiuso di proposito: sono i TRE park terminali del dispatcher
  // (`failed` = l'agente si è arreso, `blocked` = serve una mano umana,
  // `waited_out` = la serie di attese dichiarate ha sfondato il tetto). Un
  // quarto valore vorrebbe dire che qualcuno ha aggiunto un esito senza decidere
  // che fronte mostrargli: la copy del banner e della push si legge di qui, e
  // un esito senza copy propria eredita quella di un altro.
  test('task:parked accetta failed, blocked e waited_out, rifiuta il resto', () => {
    expect(validateOutbound({
      type: 'task:parked', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa', state: 'failed',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'task:parked', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa',
      state: 'blocked', reason: 'max_turns',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'task:parked', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa', state: 'waited_out',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'task:parked', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa', state: 'queued',
    }).ok).toBe(false);
    expect(validateOutbound({
      type: 'task:parked', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa', state: 'waiting',
    }).ok).toBe(false);
    expect(validateOutbound({
      type: 'task:parked', projectId: 'p-1', taskId: 't-1', taskTitle: 'Fai la cosa',
    }).ok).toBe(false);
  });

  test('task:usage-live accetta model null (turno senza modello noto)', () => {
    expect(validateOutbound({
      type: 'task:usage-live', projectId: 'p-1', taskId: 't-1',
      turnStartedAt: 1753700000000, baseMs: 12000, liveTokens: 4210, model: null,
    }).ok).toBe(true);
  });

  test('task:usage-live — `triage` è facoltativo, ma se c\'è è un booleano', () => {
    // Facoltativo perché le due metà invecchiano separate: un guscio più vecchio
    // del server non lo conosce, un server più vecchio del client non lo manda.
    const base = {
      type: 'task:usage-live', projectId: 'p-1', taskId: 't-1',
      turnStartedAt: 1753700000000, baseMs: 0, liveTokens: 0, model: 'opus',
    };
    expect(validateOutbound({ ...base, triage: true }).ok).toBe(true);
    expect(validateOutbound({ ...base, triage: false }).ok).toBe(true);
    expect(validateOutbound({ ...base, triage: 'si' }).ok).toBe(false);
  });

  test('task:usage-live — `ended`, `lastTool` e `retry` sono facoltativi, ma con la loro forma', () => {
    const base = {
      type: 'task:usage-live', projectId: 'p-1', taskId: 't-1',
      turnStartedAt: 1753700000000, baseMs: 0, liveTokens: 0, model: 'opus',
    };
    expect(validateOutbound({ ...base, ended: true }).ok).toBe(true);
    expect(validateOutbound({ ...base, lastTool: null }).ok).toBe(true);
    expect(validateOutbound({ ...base, lastTool: { name: 'Bash', input: 'bun test', since: 1 } }).ok).toBe(true);
    expect(validateOutbound({ ...base, lastTool: { name: 'Bash' } }).ok).toBe(false);
    expect(validateOutbound({ ...base, retry: { at: 2, attempt: 1, cap: 3, free: false, reason: 'Errore del provider', detail: '503' } }).ok).toBe(true);
    expect(validateOutbound({ ...base, retry: { at: 2 } }).ok).toBe(false);
  });

  test('board:global-cap — maxAgentsAuto è un BOOLEANO, non un numero', () => {
    expect(validateOutbound({ type: 'board:global-cap', maxAgentsAuto: true, maxAgents: 3 }).ok).toBe(true);
    expect(validateOutbound({ type: 'board:global-cap', maxAgentsAuto: 3, maxAgents: 3 }).ok).toBe(false);
  });

  test('board:dispatch e board:settings', () => {
    expect(validateOutbound({ type: 'board:dispatch', autoDispatch: false }).ok).toBe(true);
    expect(validateOutbound({ type: 'board:dispatch', autoDispatch: 'no' }).ok).toBe(false);
    expect(validateOutbound({
      type: 'board:settings', projectId: 'p-1', settings: { autoDispatch: true, dispatchTimeoutMin: 20 },
    }).ok).toBe(true);
  });
});

describe('validateOutbound — browser, pane, terminale, macchine', () => {
  test('browser:open-near-pane con contextId opzionale', () => {
    expect(validateOutbound({
      type: 'browser:open-near-pane', paneId: 'terminal:s-1', url: 'https://x.dev',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'browser:open-near-pane', paneId: 'terminal:s-1', contextId: 'term-s-1',
      url: 'https://x.dev',
    }).ok).toBe(true);
  });

  test('browser:open-task-tab richiede taskId e contextId', () => {
    expect(validateOutbound({
      type: 'browser:open-task-tab', taskId: 't-1', contextId: 'task-abc12345-1', url: 'https://x.dev',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'browser:open-task-tab', taskId: 't-1', url: 'https://x.dev',
    }).ok).toBe(false);
  });

  test('pane:focus-suggest — topicId obbligatorio, il resto no', () => {
    expect(validateOutbound({ type: 'pane:focus-suggest', topicId: 'topic-1' }).ok).toBe(true);
    expect(validateOutbound({
      type: 'pane:focus-suggest', topicId: 'topic-1', projectPath: '/Users/x/proj', taskId: 't-1',
    }).ok).toBe(true);
    expect(validateOutbound({ type: 'pane:focus-suggest', projectPath: '/Users/x/proj' }).ok).toBe(false);
  });

  test('terminal:activity nelle tre forme che il server manda', () => {
    expect(validateOutbound({ type: 'terminal:activity', id: 's-1', busy: true, kind: 'claude-code' }).ok).toBe(true);
    expect(validateOutbound({
      type: 'terminal:activity', id: 's-1', busy: false, finished: true, kind: 'shell',
    }).ok).toBe(true);
    expect(validateOutbound({ type: 'terminal:activity', id: 's-1', busy: false }).ok).toBe(true);
    expect(validateOutbound({ type: 'terminal:activity', id: 's-1', busy: false, kind: 'browser' }).ok).toBe(false);
  });

  test('machine:deleted incarta { id } sotto `machine` come gli altri machine:*', () => {
    expect(validateOutbound({ type: 'machine:deleted', machine: { id: 'm-1' }, payload_version: 1 }).ok).toBe(true);
    expect(validateOutbound({ type: 'machine:deleted', id: 'm-1' }).ok).toBe(false);
  });
});

describe('validateOutbound — compattazione e bundle di dev', () => {
  test('stream:compaction — prima emissione (pre) e seconda (post)', () => {
    expect(validateOutbound({
      type: 'stream:compaction', sessionKey: 'sk-1', topicId: 'topic-1', markerId: 'mk-1',
      afterMessageId: 'm-9', trigger: 'auto', preTokens: 48900, createdAt: '2026-07-28T10:00:00Z',
    }).ok).toBe(true);
    expect(validateOutbound({
      type: 'stream:compaction', sessionKey: 'sk-1', markerId: 'mk-1', afterMessageId: null,
      trigger: 'manual', preTokens: 48900, postTokens: 1200, createdAt: '2026-07-28T10:00:00Z',
    }).ok).toBe(true);
  });

  test('stream:compaction rifiuta un trigger fuori vocabolario', () => {
    expect(validateOutbound({
      type: 'stream:compaction', sessionKey: 'sk-1', markerId: 'mk-1', afterMessageId: null,
      trigger: 'watchdog', createdAt: '2026-07-28T10:00:00Z',
    }).ok).toBe(false);
  });

  // A phase the schema does not know is a dropped frame: the row stays on the old verdict until a reload.
  test('close-state:updated carries every phase and every wait of the contract', () => {
    const phases: Record<ClosePhase, true> = { closable: true, waiting: true, undeclared: true, working: true };
    const frame = (state: unknown) => validateOutbound({ type: 'close-state:updated', topicId: 't1', state }).ok;
    for (const phase of Object.keys(phases)) expect(frame({ phase, waits: [], handoff: null }), phase).toBe(true);
    for (const kind of CLOSE_WAIT_KINDS) expect(frame({ phase: 'waiting', waits: [{ key: kind, kind, label: '' }], handoff: null }), kind).toBe(true);
    expect(frame({ phase: 'closable', waits: [], handoff: null, followUp: 'missing' })).toBe(true);
    expect(frame({ phase: 'closable', waits: [], handoff: null, followUp: 'failed' })).toBe(false);
    expect(frame(null)).toBe(true);
  });

  test('ui:bundle-updated e ui:bundle-rev', () => {
    expect(validateOutbound({ type: 'ui:bundle-updated', at: 1753700000000, rev: 'index-a1b2.js' }).ok).toBe(true);
    expect(validateOutbound({ type: 'ui:bundle-updated', at: 1753700000000 }).ok).toBe(true);
    expect(validateOutbound({ type: 'ui:bundle-rev', rev: 'index-a1b2.js' }).ok).toBe(true);
    expect(validateOutbound({ type: 'ui:bundle-rev' }).ok).toBe(false);
  });
});
