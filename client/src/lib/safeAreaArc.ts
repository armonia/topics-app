/**
 * LA CURVA DELLO SCHERMO, RICAVATA — non imitata con scarti scelti a occhio.
 *
 * Una fila di comandi in fondo a un iPhone non è una riga dritta: gli angoli
 * dello schermo sono tondi, e vicino ai bordi il vetro finisce PRIMA. Chi tiene
 * la fila dritta ha due sole scelte, e sono entrambe uno spreco:
 *
 *  · alzare TUTTA la fila fino a dove passa anche l'elemento peggiore (il primo
 *    e l'ultimo) — e allora i millimetri li perde anche quello in mezzo, che
 *    l'arco non tocca;
 *  · rientrare in orizzontale finché gli estremi escono dall'arco — è ciò che
 *    fa la barra di stato della sidebar, con 32px per lato, e su 390 di
 *    larghezza sono 64 che nessuno usa.
 *
 * La terza è misurare: ogni elemento sale ESATTAMENTE di quanto l'arco gli
 * mangia alla sua ascissa, e chi sta in mezzo non sale affatto. Da lontano la
 * fila segue il bordo dello schermo; da vicino non c'è nessun numero inventato.
 *
 * ── LA FORMULA ──────────────────────────────────────────────────────────────
 * L'angolo in basso a sinistra è un quarto di cerchio di raggio R col centro in
 * (R, H−R). Un punto ad ascissa x < R può scendere fino a
 *   y(x) = H − R + √(R² − (R − x)²)
 * quindi l'arco mangia, a quell'ascissa,
 *   alzata(x) = R − √(R² − (R − x)²)
 * che vale R sul bordo (x = 0) e zero da x = R in poi. A destra è la stessa
 * cosa specchiata: al posto di x si usa la distanza dal bordo destro.
 *
 * Questa però è la legge dell'angolo APPUNTITO, ed è il caso peggiore. Una
 * scatola con l'angolo esterno tondo paga molto meno, e a filo del bordo paga
 * R meno il proprio raggio invece di R intero: la formula generale — di cui
 * quella qui sopra è il caso `r = 0` — sta in `alzataCurva`, ed è ciò che
 * permette alla fila di arrivare fino al bordo del telefono.
 *
 * Il punto che vincola una scatola è il suo angolo basso ESTERNO — il sinistro
 * per chi sta a sinistra, il destro per chi sta a destra — quindi si misura lì
 * e non al centro dell'icona: misurare al centro fa passare la scatola con
 * l'angolo dentro il vetro tondo, che è esattamente il difetto che si sente e
 * non si vede.
 *
 * ── E POI L'ANGOLO SI ARROTONDA, NON SOLO SI ALZA ───────────────────────────
 * Alzare non basta: una scatola squadrata dentro una cornice tonda resta un
 * angolo dritto accanto a una curva, e si vede. Chi tocca l'arco prende anche
 * la CURVATURA di quell'angolo, concentrica a quella dello schermo — il tasto
 * di sinistra sul suo angolo sinistro, quello di destra sul destro, quello in
 * mezzo su nessuno perché nessun bordo lo raggiunge. Vedi `curvaturaEsterna`.
 *
 * ── E IL RAGGIO DA DOVE ARRIVA ──────────────────────────────────────────────
 * Il web NON espone il raggio dello schermo: non c'è media query né API. L'unico
 * segnale che il sistema dà è il margine sicuro in basso (`--sab`), la fascia
 * dell'home indicator — e su ogni dispositivo che ha gli angoli tondi quella
 * fascia c'è. Il rapporto qui sotto è tarato sui due estremi della famiglia
 * (iPhone con indicatore: fascia 34px, raggio reale fra 44 e 55; iPad: fascia
 * ~20, raggio ~25) e SBAGLIA IN ECCESSO di proposito: un raggio stimato più
 * grande del vero alza gli estremi di qualche pixel in più, uno più piccolo li
 * fa tagliare. Il primo errore non si vede, il secondo sì.
 *
 * Fascia zero ⇒ raggio zero ⇒ alzata zero per tutti: su uno schermo squadrato
 * la fila torna dritta DA SÉ, senza un ramo dedicato. Non è un caso speciale, è
 * lo stesso calcolo con R = 0.
 *
 * Chi conosce il valore vero (una shell nativa che lo sa) può dirlo scrivendo
 * `--screen-corner-radius` sul documento: `raggioSchermo` lo preferisce alla
 * stima. Vedi `useSafeAreaArc`.
 */

/**
 * THE RADIUS OF THE IPHONES WHOSE SCREEN SIZE NAMES IT (09/12). The band alone
 * gave 54 on every phone, and the 16 Pro's glass turns at 62: the outer corner
 * of the first and last button came out sharper than the screen's, and the
 * air between them shrank from 6 on the straight edges to under 3 on the arc.
 * The portrait size in CSS pixels is the one public trace of the model; values
 * are the system's own `displayCornerRadius`. A size two models share keeps
 * the larger radius (the error that does not clip), and a size not listed
 * falls back to the band estimate below. 375x812 is left out on purpose: it is
 * the X (39) and the minis (44), but also what a 15 or 16 Pro reports with
 * Display Zoom on (its glass still turns at ~58 CSS px there), so a table value
 * would cut the corner on those; the estimate errs on the side that does not.
 */
const DISPLAY_RADIUS_BY_SIZE: Record<string, number> = {
  '414x896': 41.5, // XR, 11 (41.5), XS Max, 11 Pro Max (39)
  '390x844': 47.33, // 12, 12 Pro, 13, 13 Pro, 14
  '428x926': 53.33, // 12 Pro Max, 13 Pro Max, 14 Plus
  '393x852': 55, // 14 Pro, 15, 15 Pro, 16
  '430x932': 55, // 14 Pro Max, 15 Plus, 15 Pro Max, 16 Plus
  '402x874': 62, // 16 Pro
  '440x956': 62, // 16 Pro Max
};

/** The known corner radius of a screen this size, in either orientation; `undefined` when the size names no model. */
export function knownDisplayRadius(width: number, height: number): number | undefined {
  const short = Math.round(Math.min(width, height));
  const long = Math.round(Math.max(width, height));
  return DISPLAY_RADIUS_BY_SIZE[`${short}x${long}`];
}

/** Il rapporto fascia→raggio. Vedi il blocco sopra: sovrastima voluta. */
const RADIUS_PER_BAND = 1.6;

/**
 * Il raggio da usare per la fila, in pixel CSS.
 *
 * `override` è il valore dichiarato da chi lo sa (la variabile
 * `--screen-corner-radius`); `NaN`, negativi e zero non contano come dichiarati
 * — zero lo si ottiene già, e correttamente, da una fascia assente.
 */
export function raggioSchermo(fascia: number, override?: number, screen?: { width: number; height: number }): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override;
  if (!Number.isFinite(fascia) || fascia <= 0) return 0;
  const known = screen ? knownDisplayRadius(screen.width, screen.height) : undefined;
  if (known !== undefined) return known;
  return Math.round(fascia * RADIUS_PER_BAND);
}

/**
 * Quanto l'arco mangia a una certa distanza dal bordo laterale più vicino, a
 * una scatola che ha il suo angolo esterno arrotondato di `curvatura`.
 *
 * `distanza` è già la distanza dal bordo (sinistro o destro, chi decide è il
 * chiamante): la funzione non sa da che parte sta e non deve saperlo.
 *
 * ── L'ANGOLO TONDO SI RIPRENDE QUELLO CHE L'ARCO AVEVA PRESO ────────────────
 * Un angolo DRITTO appoggiato al bordo (distanza 0) va alzato di tutto il
 * raggio: il vetro lì non c'è ancora. Ma la scatola non ha un angolo dritto —
 * ha il suo, tondo e concentrico a quello dello schermo — e due cerchi
 * concentrici non si toccano mai: basta che il centro del suo angolo stia sulla
 * stessa diagonale del centro dell'arco.
 *
 * Con l'arco di raggio R centrato in (R, H−R) e la scatola rientrata di `d` con
 * angolo di raggio `r`, il centro del suo angolo sta in (d+r, H−a−r). Perché la
 * scatola resti dentro il vetro, i due centri devono distare al massimo R−r:
 *   (R−d−r)² + (a+r−R)² ≤ (R−r)²
 * da cui l'alzata minima
 *   a = (R−r) − √((R−r)² − (R−d−r)²)
 * che con `r = 0` torna esattamente la vecchia formula dell'angolo appuntito
 * — è la stessa legge, non un secondo calcolo — e a filo del bordo (d = 0) vale
 * R−r invece di R: su un iPhone da 54 con un tasto da 44, 32 invece di 54.
 *
 * È QUESTA la ragione per cui la fila può stare a filo del telefono. Con
 * l'angolo appuntito, «a filo» costava tutto il raggio di alzata e la fila
 * sarebbe uscita dalla barra; col suo angolo tondo costa 32, e il primo e
 * l'ultimo tasto finiscono con il bordo sul bordo del vetro.
 */
export function alzataCurva(distanza: number, raggio: number, curvatura: number): number {
  if (raggio <= 0 || !Number.isFinite(distanza)) return 0;
  const d = Math.max(0, distanza);
  const r = Math.max(0, Math.min(curvatura, raggio));
  const gioco = raggio - r;
  const scarto = raggio - d - r;
  // Fuori dall'arco (o già più tondo di lui) non c'è niente da alzare.
  if (scarto <= 0 || gioco <= 0) return 0;
  return gioco - Math.sqrt(gioco * gioco - scarto * scarto);
}

/** Una scatola della fila: dove comincia e quanto è larga, in pixel CSS. */
export interface BoxQueue {
  x: number;
  larghezza: number;
}

export interface OptionsQueue {
  /** Larghezza della fila (= dello schermo, se la fila è a tutta larghezza). */
  larghezza: number;
  /** Le scatole, in ordine di lettura. */
  scatole: readonly BoxQueue[];
  /** Il raggio degli angoli, da `raggioSchermo`. */
  raggio: number;
  /**
   * Il pavimento: quanto sta comunque sopra il bordo inferiore chi non è
   * toccato dall'arco.
   *
   * THE ROW THAT USES THIS PASSES ZERO (`MobileChromeBar`, card 1e015ad6): its
   * buttons go down to the edge of the glass, safe-area band included, and the
   * only thing allowed to lift one is the arc. The parameter stays because the
   * law "the floor is a minimum, not an addend" is what makes that possible in
   * one line, and a caller that does want a plinth has it here.
   */
  pavimento: number;
  /** Height of the boxes: together with their width it sets the corner-radius cap. */
  altezza: number;
  /** Il raggio che una scatola ha quando l'arco non la tocca. */
  standard: number;
}

/** Da che parte della scatola sta l'angolo che incontra l'arco dello schermo. */
export type LatoCurvo = 'sinistra' | 'destra' | null;

/** Come si posa e come si arrotonda una scatola della fila. */
export interface FormaScatola {
  /** Di quanto sta sopra il bordo inferiore. */
  alzata: number;
  /** Il raggio dell'angolo basso ESTERNO. Pari a `standard` se l'arco non arriva. */
  curvatura: number;
  /** Dove va applicata `curvatura`. `null` ⇒ raggio standard su tutti e quattro. */
  lato: LatoCurvo;
}

/**
 * IL RAGGIO DELL'ANGOLO ESTERNO, CONCENTRICO A QUELLO DELLO SCHERMO.
 *
 * Due scatole tonde annidate si somigliano solo se i loro archi hanno lo STESSO
 * centro: il raggio di quella dentro è quello di fuori meno il gioco fra le
 * due. Con l'angolo dello schermo a R e la scatola rientrata di `distanza`, il
 * raggio concentrico è `R − distanza`. Un raggio più piccolo lascia un angolo
 * appuntito dentro una cornice tonda, uno più grande lo scava.
 *
 * Due limiti, e sono entrambi reali:
 *  · SOTTO — mai meno del raggio standard: un angolo esterno più squadrato
 *    degli altri tre è un difetto, non una curva;
 *  · ABOVE — `lato`, the box's short side. The browser shrinks the radii
 *    when two adjacent corners do not fit on one side: the outer corner (R)
 *    and the other corner (standard) on the same side may add up to the side
 *    at most, so the concentric radius can reach `lato − standard`, not half
 *    the side. With the iPhone's 78×73 slab and a radius of 54 the cap (61)
 *    does not bite: the corner is CONCENTRIC in full and the slab rises not
 *    one pixel. With a 44 box the cap is 32, and the lift pays the rest.
 *
 * Fuori dall'arco (`distanza ≥ raggio`) non c'è nessun angolo da seguire e si
 * torna allo standard: è ciò che tiene squadrato il tasto in mezzo senza un
 * ramo dedicato a lui.
 */
export function curvaturaEsterna(distanza: number, raggio: number, lato: number, standard: number): number {
  if (raggio <= 0 || !Number.isFinite(distanza) || distanza >= raggio) return standard;
  const concentrico = raggio - Math.max(0, distanza);
  return Math.max(standard, Math.min(concentrico, lato - standard));
}

/**
 * Di quanto sta sopra il bordo inferiore ciascuna scatola, e come si arrotonda.
 *
 * ALZATA — `max()` e non una somma: il pavimento c'è già, e l'arco lo ALLARGA
 * solo dove arriva. Sommarli alzerebbe anche chi non ne ha bisogno, cioè
 * rifarebbe a mano lo spreco che questo modulo esiste per togliere.
 *
 * CURVATURA — la decide il bordo PIÙ VICINO, che è l'unico che possa toccare la
 * scatola: chi sta a sinistra curva a sinistra, chi sta a destra curva a
 * destra, e chi sta in mezzo non è toccato da nessuno dei due e resta standard.
 *
 * E si calcola PRIMA dell'alzata, perché l'alzata dipende da lei: quanto un
 * angolo è tondo decide quanto quella scatola deve salire (vedi `alzataCurva`).
 * L'ordine inverso — alzare per un angolo appuntito e poi arrotondarlo — è come
 * si finiva a stare 8px dentro il bordo invece che a filo.
 */
export function formaFila({ larghezza, scatole, raggio, pavimento, altezza, standard }: OptionsQueue): FormaScatola[] {
  return scatole.map((s) => {
    const daSinistra = s.x;
    const daDestra = larghezza - (s.x + s.larghezza);
    const vicino = Math.min(daSinistra, daDestra);
    const lontano = Math.max(daSinistra, daDestra);
    // The short side sets the cap: the box is `altezza` tall and as wide as it is.
    const curvatura = curvaturaEsterna(vicino, raggio, Math.min(altezza, s.larghezza), standard);
    // Il lato vicino porta l'angolo tondo, l'altro no: chiedere l'alzata a
    // entrambi con la stessa curvatura regalerebbe al lato lontano uno sconto
    // che il suo angolo, standard, non ha.
    const arco = Math.max(alzataCurva(vicino, raggio, curvatura), alzataCurva(lontano, raggio, standard));
    return {
      alzata: Math.round(Math.max(pavimento, arco) * 100) / 100,
      curvatura: Math.round(curvatura * 100) / 100,
      lato: curvatura === standard ? null : daSinistra <= daDestra ? 'sinistra' : 'destra',
    };
  });
}
