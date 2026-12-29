import { describe, expect, test, afterEach, beforeEach, jest } from 'bun:test';
import { createElement, useEffect } from 'react';
import * as React from 'react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mount } from '../test/reactHarness';
import type { WSMessage } from '../types';
import { boardApi, type BoardTask } from '../lib/board';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { BOARD_DONE_LIMIT, useBoardFeed, type BoardFeed } from './useBoardFeed';
import { __resetBoardTasks, patchBoardTask, setBoardTasks } from '../lib/boardTasksStore';

/**
 * ONE READER OF THE GLOBAL FEED, AND IT NEVER READS OUT OF ORDER.
 *
 * `GET /api/all-boards/tasks` was measured on 2026-08-15 on this machine at 467
 * root tasks, 1,435,735 bytes, 145 ms. Three independent surfaces re-issued it
 * on every `task:*` event and only one of them coalesced, so a burst of ten
 * agent moves cost tens of megabytes and left the slowest answer on screen.
 *
 * QUESTO FILE ERA NOVE `readFileSync(...).includes(...)`: le due proprietà che
 * costano davvero — l'inversione fra due letture e il risveglio dopo un
 * reconnect — non le eseguiva nessuno, e due delle nove guardie passavano
 * comunque (`/\} finally \{[\s\S]{0,800}?flushDeferredRead\(\)/` matcha
 * QUALUNQUE `finally` in un file da 2.000 righe). Adesso l'hook gira davvero,
 * col renderer di `test/reactHarness` e i timer finti: jsdom non è una
 * dipendenza di questo progetto e `renderToStaticMarkup` non ha un secondo
 * render, che è dove queste due cose vivono.
 *
 * Restano tre guardie sul sorgente, e solo dove il comportamento NON si può
 * eseguire da qui: riguardano `KanbanBoardPane.tsx` e `StandaloneChatGroup.tsx`,
 * che importano `@/lib/…` — un alias che `bun test` non risolve (stessa ragione
 * dichiarata in `Board/Card.test.ts` e `GlobalCapControl.test.tsx`), quindi
 * quelle superfici qui non si montano.
 *
 * @covers KANBAN-06
 */
const dir = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(dir, rel), 'utf8');

/** Una lettura in volo: la si fa atterrare quando serve, nell'ordine che serve. */
interface Pending {
  projectId: string;
  archived: boolean;
  doneLimit: number | undefined;
  olderPages: number | undefined;
  resolve: (rows: BoardTask[], doneTotal?: number) => void;
  reject: (e: Error) => void;
}

function task(id: string): BoardTask {
  // Solo i campi che il test guarda: `BoardTask` ne ha 60 e nessuno di essi
  // entra nella decisione sotto esame.
  return { id, text: id } as unknown as BoardTask;
}

const realListPage = boardApi.listPage;
let pending: Pending[] = [];

/** Fa girare le micro-task in coda (le `then` del `latestWins`) senza timer. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
  __resetBoardTasks();
  jest.useFakeTimers();
  pending = [];
  boardApi.listPage = ((projectId: string, opts: { archived?: boolean; doneLimit?: number; olderPages?: number }) =>
    new Promise((resolve, reject) => {
      pending.push({
        projectId, archived: opts.archived === true, doneLimit: opts.doneLimit, olderPages: opts.olderPages, reject,
        resolve: (rows, doneTotal) => resolve({ tasks: rows, doneTotal: doneTotal ?? null }),
      });
    })) as typeof boardApi.listPage;
});

afterEach(() => {
  jest.useRealTimers();
  boardApi.listPage = realListPage;
});

/**
 * Monta l'hook su una board che si può cambiare da fuori, come fa la pane
 * quando l'utente passa a un altro progetto (o apre l'archivio).
 */
function mountFeed(first: { projectId: string; showArchived?: boolean; allDone?: boolean }) {
  // La sonda pubblica ciò che ha in mano da un EFFETTO, non dal corpo del
  // render: scrivere fuori durante il render è un effetto collaterale, e le
  // regole dei hook lo vietano (giustamente — qui poi girerebbe due volte).
  const box: { query: { projectId: string; showArchived: boolean; allDone: boolean }; feed: BoardFeed | null } = {
    query: { projectId: first.projectId, showArchived: first.showArchived === true, allDone: first.allDone === true },
    feed: null,
  };
  const errors: Array<string | null> = [];
  let emit: (msg: unknown) => void = () => {};
  const onMessage = (handler: (msg: WSMessage) => void) => {
    emit = handler as (msg: unknown) => void;
    return () => { emit = () => {}; };
  };
  const Probe = (): null => {
    const feed = useBoardFeed({
      mode: 'project',
      projectId: box.query.projectId,
      showArchived: box.query.showArchived,
      onError: (m) => { errors.push(m); },
      allDone: box.query.allDone,
      onMessage,
    });
    useEffect(() => { box.feed = feed; });
    return null;
  };
  const h = mount(createElement(Probe));
  return {
    now: (): BoardFeed => box.feed!,
    errors,
    send: (msg: unknown) => emit(msg),
    setQuery(next: { projectId?: string; showArchived?: boolean; allDone?: boolean }) {
      box.query = { ...box.query, ...next };
      h.rerender();
    },
    unmount: () => h.unmount(),
  };
}

describe('useBoardFeed: la risposta è di CHI ha chiesto per ultimo', () => {
  test('project mode has no global-store callbacks; switching to all subscribes to current rows', async () => {
    type Subscribe = (callback: () => void) => () => void;
    type ExternalHook = <T>(subscribe: Subscribe, snapshot: () => T) => T;
    const counted = new Map<Subscribe, Subscribe>();
    const box: { mode: 'project' | 'all'; callbacks: number; feed: BoardFeed | null } = {
      mode: 'project', callbacks: 0, feed: null,
    };
    const Probe = () => {
      // Count calls from the REAL subscriptions, not renderer invocations:
      // reactHarness deliberately implements no React render bailouts.
      const internals = (React as unknown as Record<string, { H: { useSyncExternalStore: ExternalHook } }>).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
      const dispatcher = internals.H;
      const original = dispatcher.useSyncExternalStore;
      dispatcher.useSyncExternalStore = (subscribe, snapshot) => {
        if (!counted.has(subscribe)) counted.set(subscribe, (callback) => subscribe(() => {
          box.callbacks++;
          callback();
        }));
        return original(counted.get(subscribe)!, snapshot);
      };
      let feed: BoardFeed;
      try {
        feed = useBoardFeed({ mode: box.mode, projectId: 'own', showArchived: false, onError: () => {}, allDone: false });
      } finally { dispatcher.useSyncExternalStore = original; }
      useEffect(() => { box.feed = feed; });
      return null;
    };
    setBoardTasks([{ ...task('elsewhere'), projectId: 'other' }]);
    const h = mount(createElement(Probe));
    try {
      pending[0].resolve([task('own-row')]);
      await settle();
      const projectRows = box.feed!.tasks;
      box.callbacks = 0;
      for (let i = 1; i <= 20; i++) patchBoardTask('elsewhere', { agentTokens: i });
      console.info(JSON.stringify({ probe: 'project-board-subscriptions', updatesElsewhere: 20, callbacks: box.callbacks }));
      expect(box.callbacks).toBe(0);
      expect(box.feed!.tasks).toBe(projectRows);

      box.mode = 'all';
      h.rerender();
      expect(box.feed!.tasks[0].agentTokens).toBe(20);
      patchBoardTask('elsewhere', { agentTokens: 21 });
      expect(box.feed!.tasks[0].agentTokens).toBe(21);
      expect(box.callbacks).toBeGreaterThan(0);

      box.mode = 'project';
      h.rerender();
      box.callbacks = 0;
      patchBoardTask('elsewhere', { agentTokens: 22 });
      expect(box.callbacks).toBe(0);
    } finally { h.unmount(); }
  });

  /**
   * IL GUASTO. Due letture si sovrappongono (cambio board, o un burst di
   * eventi) e tornano invertite: senza la guardia vince chi scrive per ultimo,
   * cioè la PIÙ VECCHIA, e sullo schermo resta la board di prima — con nessun
   * evento successivo che la corregga, perché l'evento è già passato.
   */
  test('due letture invertite: resta quella chiesta per ULTIMA', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    expect(pending.length).toBe(1);
    expect(pending[0]!.projectId).toBe('board-A');
    expect(f.now().loading).toBe(true);

    // Si cambia board mentre la prima è ancora in volo. La finestra del
    // coalescer è aperta, quindi la seconda parte alla sua chiusura.
    f.setQuery({ projectId: 'board-B' });
    expect(pending.length).toBe(1);
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(2);
    expect(pending[1]!.projectId).toBe('board-B');

    // Arrivano invertite: prima la SECONDA…
    pending[1]!.resolve([task('b1'), task('b2')]);
    await settle();
    expect(f.now().tasks.map((t) => t.id)).toEqual(['b1', 'b2']);
    expect(f.now().loading).toBe(false);

    // …e poi la prima, che è la risposta a una domanda che non è più questa.
    pending[0]!.resolve([task('a1')]);
    await settle();
    expect(f.now().tasks.map((t) => t.id), 'la lettura superata ha riscritto sopra').toEqual(['b1', 'b2']);
    // E non riapre lo spinner: `loading` è derivato dalla chiave della risposta.
    expect(f.now().loading).toBe(false);
    f.unmount();
  });

  /**
   * L'altra metà: anche un FALLIMENTO superato deve tacere. Un errore che
   * atterra sopra una lista buona lascia la board giusta sotto una riga rossa
   * che non riguarda più niente.
   */
  test('un fallimento superato non scrive il suo errore sopra una risposta buona', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    f.setQuery({ projectId: 'board-B' });
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(2);

    pending[1]!.resolve([task('b1')]);
    await settle();
    expect(f.errors.at(-1)).toBeNull();

    pending[0]!.reject(new Error('boom'));
    await settle();
    expect(f.errors.at(-1), "l'errore della lettura superata è arrivato in cima").toBeNull();
    expect(f.now().tasks.map((t) => t.id)).toEqual(['b1']);
    f.unmount();
  });

  /**
   * L'ARCHIVIO È UN'ALTRA DOMANDA, non un filtro: la chiave della lettura porta
   * anche quello. Senza, la risposta della board viva chiudeva lo spinner
   * dell'archivio mostrando le righe sbagliate.
   */
  test('la chiave della lettura distingue archivio e vivi', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    f.setQuery({ showArchived: true });
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(2);
    expect(pending[1]!.archived).toBe(true);

    // Risponde per prima la lettura dei VIVI, che è ormai superata.
    pending[0]!.resolve([task('vivo')]);
    await settle();
    expect(f.now().tasks).toEqual([]);
    expect(f.now().loading, "una risposta di un'altra domanda ha chiuso lo spinner").toBe(true);

    pending[1]!.resolve([task('archiviato')]);
    await settle();
    expect(f.now().tasks.map((t) => t.id)).toEqual(['archiviato']);
    expect(f.now().loading).toBe(false);
    f.unmount();
  });

  /**
   * UN RECONNECT È UN BUCO, NON UNA PAUSA: i `task:*` trasmessi mentre il
   * socket era giù arrivano a un socket che non esiste più e nessuno li
   * ripete. Senza questa rilettura la board resta com'era prima del riavvio
   * finché qualcos'altro non si muove.
   */
  test('il ritorno del WebSocket rilegge; e senza di lui non rilegge nessuno', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    pending[0]!.resolve([task('vecchia')]);
    await settle();
    // La finestra del coalescer si chiude senza code: da qui in poi una
    // lettura in più può venire solo da un evento.
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(1);

    // Controllo negativo: un 'close' non è un ritorno, e non deve leggere.
    dispatchLifecycle('close');
    jest.advanceTimersByTime(400);
    expect(pending.length, 'ha riletto su un evento che non è il ritorno').toBe(1);

    dispatchLifecycle('open');
    expect(pending.length).toBe(2);
    pending[1]!.resolve([task('fresca')]);
    await settle();
    expect(f.now().tasks.map((t) => t.id)).toEqual(['fresca']);
    f.unmount();
  });

  /**
   * FINIRE IL GESTO NON È LEGGERE. `endDrag` rilasciava la GET parcheggiata
   * durante il drag, e la pane lo chiama PRIMA della PATCH del drop: la lettura
   * partiva prima della scrittura, tornava con lo stato di partenza e riportava
   * la card nella colonna di prima per un giro di rete intero.
   */
  test('la lettura parcheggiata durante il drag esce con flushDeferredRead, non con endDrag', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    pending[0]!.resolve([task('t1')]);
    await settle();
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(1);

    f.now().beginDrag();
    f.now().refetch();
    expect(pending.length, 'ha letto con la card in mano').toBe(1);

    f.now().endDrag();
    jest.advanceTimersByTime(400);
    expect(pending.length, 'la lettura è partita alla fine del gesto, prima della PATCH').toBe(1);

    f.now().flushDeferredRead();
    expect(pending.length).toBe(2);
    // E una seconda chiamata non ne fa partire un'altra: la coda era una sola.
    f.now().flushDeferredRead();
    expect(pending.length).toBe(2);
    f.unmount();
  });

  /**
   * E le righe restano ferme finché la card è in mano: sostituirle sotto il
   * puntatore fa scattare il layout e il gesto salta.
   */
  test('durante il drag le righe non cambiano, ma la patch ottimistica sì', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    pending[0]!.resolve([task('t1'), task('t2')]);
    await settle();
    jest.advanceTimersByTime(400);

    // Una lettura partita PRIMA del gesto: è l'unica che può atterrare mentre
    // la card è in mano (quelle chieste dopo restano parcheggiate).
    f.now().refetch();
    expect(pending.length).toBe(2);
    f.now().beginDrag();
    pending[1]!.resolve([task('t9')]);
    await settle();
    expect(f.now().tasks.map((t) => t.id), 'le righe sono cambiate sotto il puntatore').toEqual(['t1', 't2']);

    // La mossa da tastiera scrive DENTRO il gesto: quella deve vedersi.
    f.now().patchTask('t2', { status: 'done' });
    expect(f.now().tasks.map((t) => t.status)).toEqual([undefined as never, 'done']);

    f.now().endDrag();
    expect(f.now().tasks.map((t) => t.id)).toEqual(['t9']);
    f.unmount();
  });
});

/**
 * Le tre superfici qui sotto non si montano da `bun test` (alias `@/`), quindi
 * di loro resta il controllo sul sorgente: chi ha il diritto di leggere il feed.
 */
describe('il feed globale ha un lettore solo', () => {
  test('the board pane does not read the global feed itself', () => {
    // `useGlobalBoard` already owns and coalesces exactly this feed and
    // publishes it in `boardTasksStore`. A second reader is a second answer.
    const s = ['KanbanBoardPane.tsx', 'useBoardLiveEvents.ts', 'useBoardLanding.ts', 'useBoardDrawerSync.ts']
      .map((f) => src(`../components/Board/${f}`)).join('\n');
    expect(s.includes('boardApi.listAll(')).toBe(false);
    // The project/archive read stays local (nobody else wants it), but it goes
    // through the same hook, so the coalescing and the ordering guard are not
    // something the next edit can forget.
    expect(s.includes('boardApi.list(')).toBe(false);
    expect(s.includes('useBoardFeed(')).toBe(true);
  });

  test('the topic → task index derives from the store, it does not fetch', () => {
    // Mounted unconditionally in App: its fetch fired App-wide on every task
    // event, uncoalesced, and could install a superseded snapshot into the
    // shared chat store.
    const s = src('./useTaskTopicIndex.ts');
    expect(s.includes('boardApi.')).toBe(false);
    expect(s.includes('subscribeBoardTasks(')).toBe(true);
  });

  test('e chi scrive la rilascia quando la PATCH ha risposto, non prima', () => {
    const pane = src('../components/Board/useBoardDrag.ts');
    // Il `finally` di `dropTo` e nessun altro: la vecchia regex accettava
    // QUALUNQUE `finally` seguito, entro 800 caratteri, da un
    // `flushDeferredRead()` — in un file da 2.000 righe non poteva fallire.
    const from = pane.indexOf('const dropTo');
    expect(from, 'dropTo è sparito dalla pane').toBeGreaterThan(-1);
    const body = pane.slice(from, pane.indexOf('\n  }, [', from));
    expect(/\} finally \{[\s\S]*?flushDeferredRead\(\)/.test(body)).toBe(true);
    // …e la gesture che NON produce una scrittura non deve lasciarla appesa.
    expect(pane.includes('else flushDeferredRead()')).toBe(true);
  });

  test('una lista atterrata durante la scrittura non riporta indietro il drop', () => {
    // La regola è pura e provata in `lib/boardOrder.test.ts`
    // (`applyPendingWrites`): qui si guarda che la pane la applichi davvero fra
    // il feed e le colonne.
    const pane = src('../components/Board/KanbanBoardPane.tsx');
    expect(pane).toContain('applyPendingWrites(feedTasks, pendingWrites)');
    expect(src('../components/Board/useBoardDrag.ts')).toContain('setPendingWrites(');
  });

  test('the general board gets a STABLE onOpenTopic, like the project one', () => {
    // An inline arrow here is a new prop identity on every parent render, which
    // defeats the memo on every card of the board. Asserzione POSITIVA: la prop
    // dev'essere un identificatore (una `useCallback` con un nome), non
    // «qualcosa che non comincia con una parentesi» — che era vero per
    // qualunque espressione.
    const s = src('../components/Layout/StandaloneChatGroup.tsx');
    const prop = /onOpenTopic=\{([^}]*)\}/.exec(s);
    expect(prop, 'onOpenTopic è sparito dalla board generale').not.toBeNull();
    expect(prop![1]!.trim()).toMatch(/^[A-Za-z_$][\w$]*$/);
    // E quel nome è memoizzato dove è dichiarato.
    expect(s).toContain(`const ${prop![1]!.trim()} = useCallback(`);
  });
});

describe('useBoardFeed: the cap holds only while no closed card is on screen', () => {
  const closed = (id: string): BoardTask => ({ id, text: id, status: 'done' }) as unknown as BoardTask;

  test('Done hidden: one read, capped, and it says how many closed cards stayed behind', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    expect(pending.length).toBe(1);
    expect(pending[0]!.doneLimit).toBe(BOARD_DONE_LIMIT);
    pending[0]!.resolve([task('open'), closed('d1'), closed('d2')], 50);
    await settle();
    expect(f.now().olderDone).toBe(48);
    f.unmount();
  });

  test('every closed card wanted at open: ONE read, every page of them', async () => {
    const f = mountFeed({ projectId: 'board-A', allDone: true });
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(1);
    expect(pending[0]!.olderPages).toBe(Infinity);
    pending[0]!.resolve([task('open'), closed('d1')]);
    await settle();
    jest.advanceTimersByTime(400);
    expect(pending.length, 'no second read behind the first').toBe(1);
    expect(f.now().olderDone).toBe(0);
    f.unmount();
  });

  test('Done turned on over a capped answer: one full read; turned off: none', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    pending[0]!.resolve([task('open'), closed('d1'), closed('d2')], 50);
    await settle();
    f.setQuery({ allDone: true });
    await settle();
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(2);
    expect(pending[1]!.olderPages).toBe(Infinity);
    // Held until the answer: the Done count must not dip to the capped rows while the rest travels.
    expect(f.now().olderDone).toBe(48);
    pending[1]!.resolve([task('open'), closed('d1'), closed('d2')]);
    await settle();
    jest.advanceTimersByTime(400);
    expect(pending.length, 'no tail read queued behind the full one').toBe(2);
    expect(f.now().olderDone).toBe(0);
    expect(f.now().loading).toBe(false);
    // Off again: the rows on hand hold more than the cap, nothing is read.
    f.setQuery({ allDone: false });
    await settle();
    jest.advanceTimersByTime(400);
    expect(pending.length).toBe(2);
    f.unmount();
  });

  test('"show more" past the rows on hand asks for one more page each time', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    expect(pending[0]!.olderPages).toBe(0);
    pending[0]!.resolve([task('open'), closed('d1')], 500);
    await settle();
    f.now().loadOlderDone();
    jest.advanceTimersByTime(400);
    await settle();
    expect(pending[1]!.olderPages).toBe(1);
    pending[1]!.resolve([task('open'), closed('d1'), closed('d2')], 500);
    await settle();
    expect(f.now().olderDone).toBe(498);
    f.unmount();
  });

  test('the archive is never capped', async () => {
    const f = mountFeed({ projectId: 'board-A', showArchived: true });
    expect(pending[0]!.archived).toBe(true);
    expect(pending[0]!.doneLimit).toBeUndefined();
    f.unmount();
  });
});

/** @covers FEEDCOST-07 */
describe('useBoardFeed: a project board writes its frames into the rows', () => {
  const card = (id: string, over: Partial<BoardTask> = {}): BoardTask =>
    ({ id, projectId: 'board-A', text: id, status: 'todo', ...over }) as unknown as BoardTask;

  test('a move, a new card and a deletion are on screen with no read; another board changes nothing', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    pending[0]!.resolve([card('a'), card('b')]);
    await settle();
    jest.advanceTimersByTime(400);
    f.send({ type: 'task:updated', projectId: 'board-A', task: card('a', { status: 'review' }) });
    f.send({ type: 'task:created', projectId: 'board-A', task: card('c') });
    f.send({ type: 'task:deleted', projectId: 'board-A', taskId: 'b' });
    f.send({ type: 'task:created', projectId: 'other', task: card('x', { projectId: 'other' }) });
    await settle();
    expect(f.now().tasks.map((t) => [t.id, t.status])).toEqual([['a', 'review'], ['c', 'todo']]);
    expect(pending.length).toBe(1);
    // The rows no frame carried are read two minutes after the last read.
    jest.advanceTimersByTime(121_000);
    expect(pending.length).toBe(2);
    f.unmount();
  });

  test('a new step reads the board at once; a deletion on another board does not', async () => {
    const f = mountFeed({ projectId: 'board-A' });
    pending[0]!.resolve([card('a', { subtaskCount: 1, subtaskDoneCount: 0 })]);
    await settle();
    jest.advanceTimersByTime(400);
    f.send({ type: 'task:deleted', projectId: 'other', taskId: 'x' });
    jest.advanceTimersByTime(1_000);
    expect(pending.length).toBe(1);
    f.send({ type: 'task:created', projectId: 'board-A', task: card('step', { parentTaskId: 'a' }) });
    jest.advanceTimersByTime(1_000);
    expect(pending.length).toBe(2);
    f.unmount();
  });
});
