/**
 * Chi si sta trascinando, ADESSO, dentro questa finestra.
 *
 * ── Perché non basta il `dataTransfer` ──────────────────────────────────────
 * Durante `dragover` il browser espone i TIPI ma non i DATI: `getData()` torna
 * stringa vuota fino al `drop`. È una regola di privacy (una pagina non deve
 * poter leggere un file trascinato solo perché ci passi sopra), e non si
 * aggira. La conseguenza pratica è che chi riceve non può sapere COSA sta per
 * atterrare finché non è atterrato — quindi può disegnare solo un rettangolo
 * generico, e l'anteprima diventa un cartello colorato invece che la cosa.
 *
 * Qui il mittente e il destinatario sono lo stesso documento, quindi il dato
 * non ha bisogno di passare dal `dataTransfer` per arrivare: basta lasciarlo
 * su un ripiano condiviso, e il `dataTransfer` resta l'unica autorità al
 * momento del drop (è l'unico che funziona anche fra due finestre).
 *
 * Vale finché il drag è vivo: si pulisce da solo al `dragend`, che il browser
 * emette SEMPRE sull'elemento sorgente — anche se il drop è caduto fuori dalla
 * finestra, o è stato annullato con Escape.
 */

let draggedPane: string | null = null;
let listening = false;
const startListeners = new Set<(paneId: string) => void>();

/** Told of every tab drag that starts in this window, from any row or strip. */
export function onPaneDragStart(tell: (paneId: string) => void): () => void {
  startListeners.add(tell);
  return () => { startListeners.delete(tell); };
}

/**
 * Ricorda la pane che parte. Da chiamare nel `dragstart`, accanto al
 * `setData` — non al posto suo: fra due finestre questo ripiano è vuoto e
 * comanda il `dataTransfer`.
 */
export function rememberDraggedPane(paneId: string): void {
  draggedPane = paneId;
  for (const tell of startListeners) tell(paneId);
  // UN listener per la vita del modulo, non uno per gesto.
  //
  // Con `{ once: true }` ne nasceva uno a ogni `dragstart` e ne moriva uno a
  // ogni `dragend`: finché i due si alternano il conto torna, ma un gesto che
  // finisce senza `dragend` (o due drag annidati) lascia listener appesi che
  // si accumulano e sparano tutti al primo `dragend` successivo. Uno solo,
  // registrato una volta, non ha stati intermedi da sbagliare.
  //
  // And `drop` as well as `dragend`: a drop handler that unmounts the dragged
  // source (a cross-group move does) swallows the `dragend` that would clear
  // the shelf, so the NEXT drag reads as same-window even when it came from
  // another one, and PaneTabBar gets `isCrossGroupDrag` and the dragged
  // group's size wrong. Every other reset in the repo listens for the pair.
  if (!listening) {
    window.addEventListener('dragend', forgetDraggedPane);
    window.addEventListener('drop', forgetDraggedPane);
    listening = true;
  }
}

/** La pane in volo, o `null` se il drag viene da un'altra finestra. */
export function draggedPaneId(): string | null {
  return draggedPane;
}

export function forgetDraggedPane(): void {
  draggedPane = null;
}
