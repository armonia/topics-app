
import { useT } from '../../hooks/useT';/**
 * NotificationBadge — small primary-coloured pill showing an unread or
 * activity count. Single canonical look across the app (sidebar topic
 * row, sidebar project row, sidebar section header, top tab bar).
 *
 * - Auto-hides when count <= 0 (the parent doesn't have to gate the
 *   render conditionally; this matches the previous inline contract at
 *   every call site).
 * - Says the number up to three figures, then thousands as «1,2K» / «12K»
 *   (`formatBadgeCount`): «99+» hid whether 104 or 900 things wait. Only the
 *   `compact` badge of the 20px tab slot keeps «99+», the exact count is in
 *   the tab's name there.
 *
 * Don't roll your own pill in a new surface — drop this in. If you
 * genuinely need a different colour or size, extend with a variant
 * prop rather than copy-pasting the className.
 */

/**
 * The figure a badge shows. Up to 999 the count itself; then thousands with one
 * decimal under ten in the system's own notation («1,2K» in Italian, «1.2K»
 * in English) and whole above («12K»). `compact` is the 20px tab slot, where
 * three figures are the most that fit: there «99+» stays.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the badge's own formatter, tested on its own
export function formatBadgeCount(count: number, { compact = false, locale }: { compact?: boolean; locale?: string } = {}): string {
  if (compact) return count > 99 ? '99+' : String(count);
  if (count <= 999) return String(count);
  if (count < 10_000) {
    const tenths = Math.floor(count / 100) / 10;
    return `${tenths.toLocaleString(locale, { maximumFractionDigits: 1 })}K`;
  }
  return `${Math.floor(count / 1000)}K`;
}

interface NotificationBadgeProps {
  count: number;
  /** Extra wrapper classes (margins, visibility toggles like
   *  `group-hover/proj:hidden`). */
  className?: string;
  /** Optional accessible label override; defaults to "{n} unread". */
  ariaLabel?: string;
  /** Optional tooltip. */
  title?: string;
  /** `onFill` = the badge sits ON an attention fill (amber/blue). Use a
   *  translucent-white pill so it stays legible instead of the default
   *  primary-blue, which rendered blue-on-blue (invisible) on the awaiting fill. */
  variant?: 'default' | 'onFill' | 'needsYou' | 'quiet';
  testId?: string;
  /** The badge lives in a fixed 20px box (the tab slot, TABSLOT-02): it trims
   *  its padding, and "99+" drops to the nano step with none, so no count
   *  spills out of the box in any UI font a runner resolves (DejaVu included).
   *  The exact count stays in `ariaLabel` and in the host's name. */
  compact?: boolean;
}

export function NotificationBadge({ count, className = '', ariaLabel, title, variant = 'default', testId, compact = false }: NotificationBadgeProps) {
  const tr = useT();
  if (count <= 0) return null;
  const display = formatBadgeCount(count, { compact });
  // Measured on WebKit: "13" at the mini step with `px-1` is 22.6px, "99+" 27;
  // the slot is 20. Two figures fit with 2px of padding, three only at nano,
  // with no padding and the tighter tracking: the Linux CI draws DejaVu Sans,
  // where "99+" at nano with `tracking-tight` and `px-px` was 21.4px. Now it is
  // 18.7 there, 19.3 in Verdana (the widest we measured), 16.9 with SF.
  const size = !compact ? 'text-mini px-1'
    : display.length > 2 ? 'text-nano px-0 tracking-tighter'
    : 'text-mini px-0.5';
  // `onFill`: a translucent-black pill + white text reads on BOTH attention
  // fills (dark-text amber AND white-text blue), where the default primary-blue
  // pill went blue-on-blue (invisible) on the awaiting surface.
  // `needsYou`: the amber of the 'needs-you' tier with dark text, the same
  // pair as the amber fill (white on amber is ~2:1): the inbox's button when
  // one of the lit subjects waits for an answer.
  // `quiet`: grey with the figure, for warnings that ask nothing of the person
  // (the hub's alerts in the bell): amber stays for what waits for an answer.
  const tone = variant === 'onFill'
    ? 'bg-black/35 text-white'
    : variant === 'needsYou'
      ? 'bg-amber-500 text-black'
      : variant === 'quiet'
        ? 'bg-app-text-tertiary text-app-bg'
        : 'bg-primary text-white';
  return (
    <span
      // Il conteggio come DATO, accanto al conteggio come testo. `aria-label` è
      // una frase tradotta: un test che ci si aggancia si rompe il giorno in cui
      // la frase si riscrive, e nel frattempo la frase non si può più migliorare
      // (vedi tests/e2e/CONVENTIONS.md → «Never anchor on translated copy»).
      // Questo attributo non parla nessuna lingua ed è il segnale su cui
      // agganciarsi.
      data-notification-count={display}
      data-testid={testId}
      // `leading-4` e non `leading-none`, ed è la ragione per cui il numero non
      // stava al centro del pallino: con `leading-none` la riga di testo è alta
      // quanto il carattere (11px) dentro una pastiglia da 16, quindi nasce a
      // (16 − 11) / 2 = 2,5px — mezzo pixel — e la cifra si posa mezza riga di
      // sub-pixel più in basso del centro del cerchio (misurato: +0,62px).
      // Con l'interlinea PARI all'altezza della pastiglia la riga non ha
      // mezze-guide da scavalcare e il conto torna intero. Resta anche ora che
      // c'è `cap-box`: è ciò che tiene decente la pastiglia sui motori dove
      // `text-box-*` non esiste ancora.
      //
      // …ma da solo non bastava, e il resto lo faceva vedere solo il runner
      // Linux. Qualunque centratura verticale — `items-center` come
      // `content-center` — centra la LINE BOX, e dentro la line box il motore
      // posa il testo per BASELINE: l'inchiostro di una cifra, che sta tutto
      // sopra la baseline, cade fuori asse di una quantità fatta di sole
      // metriche del font (ascent, descent, altezza della cifra; la formula
      // esatta è accanto alla utility, in index.css). Con la pila UI di macOS
      // vale +0,12px e non si vede; con quella che risolve un Linux (profilo
      // DejaVu: ascent 10, descent 3 a 11px) vale −1px su un pallino da 16, e
      // si vede. `cap-box` stringe la line box a cap-height→baseline, cioè al
      // rettangolo che l'occhio chiama «la cifra»: centrare quello è centrare
      // la cifra, su qualunque font. I numeri, font per font, stanno accanto
      // alla utility in index.css.
      //
      // `cap-box` porta anche il `display` e la centratura — al posto di
      // `flex items-center justify-center`, che non c'è più qui: la trim agisce
      // sulle line box del proprio blocco, e in un flex il testo nudo sta in un
      // item anonimo che nessuna regola raggiunge (verificato: con `flex` la
      // trim non sposta un centesimo). Le due centrature, quella nuova e quella
      // di prima come fallback, stanno nella stessa regola apposta: separate,
      // a decidere sarebbe l'ordine dentro `@layer utilities`.
      className={`flex-shrink-0 ${tone} ${size} font-semibold rounded-full min-w-4 h-4 cap-box leading-4 tabular-nums ${className}`}
      aria-label={ariaLabel ?? tr('names.unread', { n: count })}
      title={title}
    >
      {display}
    </span>
  );
}
