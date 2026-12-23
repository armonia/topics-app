import { createContext, useContext, useEffect } from 'react';
import { holdKey, holdKeyWhileIdle } from './registry';

/**
 * The keys of every pane shell around us, outermost first. Published by
 * `PaneKeepAlive`, the one component that always knows its own.
 *
 * ALL of them, not just the nearest: unmounting a project window takes the chat
 * inside it down too, so holding the chat alone holds nothing.
 *
 * Perché un context e non una prop: il guscio keep-alive CONGELA l'elemento
 * React del sottoalbero per ottenere il bailout, quindi una prop nuova non
 * arriverebbe mai a una pane nascosta. React invece propaga i context
 * ATTRAVERSO il bailout — è la stessa ragione per cui una chat nascosta continua
 * a ricevere i suoi messaggi (vedi la nota in `PaneKeepAlive.tsx`). Qui il
 * valore è comunque costante per tutta la vita della pane, quindi non provoca
 * nemmeno un render.
 */
export const PaneKeysContext = createContext<readonly string[]>([]);

/**
 * Trattiene la pane che ci ospita finché `active` è vero: nessuno sfratto, per
 * quante altre pane si aprano.
 *
 * Si usa per il lavoro che uno SMONTAGGIO PERDEREBBE, non per "questa pane è
 * importante". I casi reali oggi:
 *
 *  - una pane browser mentre un agente la sta guidando: smontarla toglierebbe
 *    al server l'esecutore delle sue operazioni
 *    (`server/browser-native-delegate.ts`);
 *  - a browser pane hidden while it holds a login typed halfway: a reload
 *    brings back the cookies and a saved login, not the form in progress
 *    (`lib/shell/pendingLogin.ts`, card 7a61541d);
 *  - una chat con immagini o file in attesa di invio, o con un messaggio in
 *    modifica: sono gli unici pezzi di stato della chat che NON sono già
 *    persistiti (bozza, coda e scroll lo sono).
 *
 * Fuori da una pane (una superficie che non passa da `PaneKeepAlive`) non fa
 * nulla: nessuna chiave da trattenere, nessun errore.
 */
export function usePaneHold(active: boolean): void {
  useKeysHold(active, holdKey);
}

/**
 * For work an unmount does NOT lose (a running turn, a saved draft, a live
 * terminal): keeps the pane from going because time passed, not from the cap.
 */
export function usePaneIdleHold(active: boolean): void {
  useKeysHold(active, holdKeyWhileIdle);
}

function useKeysHold(active: boolean, hold: (key: string) => () => void): void {
  const keys = useContext(PaneKeysContext);
  useEffect(() => {
    if (!active) return;
    const releases = keys.map(hold);
    return () => { for (const release of releases) release(); };
  }, [keys, active, hold]);
}
