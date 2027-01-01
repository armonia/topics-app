import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Menu } from './Menu';
import { LevelBack } from './LevelBack';
import { useMobile } from '../../hooks/useMobile';
// Import RELATIVO e non `@/lib/...`: l'alias lo risolve Vite, non `bun test`, e
// questo file finisce nel grafo di componenti che i test unitari importano
// davvero (`Settings/IdentitySection.test.tsx`) — con l'alias quei test
// morivano su «Cannot find module».
import { POPOVER_ITEM } from '../../lib/popoverStyles';

/**
 * Select — l'UNICO selettore a scelta singola dell'app, e il rimpiazzo del
 * `<select>` nativo.
 *
 * PERCHÉ ESISTE. Un `<select>` è l'unico controllo di modulo che il sistema
 * operativo si riserva di disegnare per intero: su iOS apre la ruota nativa,
 * su macOS il menu di sistema, e in mezzo a una UI disegnata si legge come un
 * pezzo di un'altra applicazione — carattere suo, margini suoi, tema suo. Il
 * progetto ha già una primitiva per le superfici fluttuanti (`Menu`: portal su
 * <body>, piazzamento con flip + clamp, chiusura fuori/Escape con restore del
 * fuoco, navigazione a frecce, foglio dal basso su mobile, `Z_POPOVER`) e non
 * aveva il controllo che la usa per la scelta di UN valore. Questo è quello.
 *
 * COSA NON FA, e di proposito:
 *  - non è un combobox con ricerca (per quello c'è il pattern `unmanagedFocus`
 *    di `Menu`, usato dal picker dei modelli): qui le liste sono corte e una
 *    casella di ricerca sarebbe un secondo bersaglio da centrare col dito;
 *  - non è multi-selezione: quella è una lista di interruttori, non un menu.
 *
 * ACCESSIBILITÀ. Il grilletto è un `<button>` con `role="combobox"` +
 * `aria-expanded` + `aria-controls`; il pannello è il `role="listbox"` di
 * `Menu`, e ogni riga è un `role="option"` con `aria-selected`. È il pattern
 * ARIA del select, cioè quello che uno screen reader annuncia già come tale —
 * non un `div` che sembra un menu.
 *
 * IL DITO. Il grilletto porta `coarse:min-h-[44px]`: dove c'è un dito il
 * bersaglio è 44px, la stessa soglia che `POPOVER_ITEM` applica alle righe del
 * pannello. Il gate è `coarse:` (any-pointer) e non una larghezza, per la
 * ragione scritta in `popoverStyles.ts`: un telefono in orizzontale è largo
 * come un portatile e ha comunque un dito.
 */

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** Seconda riga sotto l'etichetta, per le voci che hanno bisogno di una glossa. */
  hint?: string;
  disabled?: boolean;
  /** Heading above the run of options that share it (the native `<optgroup>`). */
  group?: string;
}

interface SelectProps<T extends string> {
  value: T;
  options: ReadonlyArray<SelectOption<T>>;
  onChange: (value: T) => void;
  /** Nome accessibile: obbligatorio, perché il grilletto mostra il VALORE, e un
   *  nome che cambia col valore non è un nome. */
  ariaLabel: string;
  disabled?: boolean;
  /** Testo del grilletto quando `value` non è fra le opzioni (lista non ancora
   *  caricata, valore rimosso a monte). */
  placeholder?: string;
  /** Bordo del grilletto a cui il pannello si allinea (default 'left'). */
  align?: 'left' | 'right';
  /** Classi extra sul grilletto (larghezze, `flex-shrink-0`, …). */
  className?: string;
  /** A value too long for the trigger goes on a second line instead of being cut. */
  wrap?: boolean;
  /** `data-testid` sul grilletto — è lui l'ancora del controllo per i test. */
  testId?: string;
  /** Commands under the options. They are not values: the options keep a listbox
   *  of their own, and the commands bring their own role. */
  footer?: (close: () => void) => ReactNode;
  /** The list is about to be read: load it now. */
  onOpen?: () => void;
  /** Takes the focus when it appears, in place of what the person just pressed. */
  autoFocus?: boolean;
}

const TRIGGER_BASE =
  'flex items-center gap-1.5 rounded-md border border-app-border bg-surface px-2 py-1 ' +
  'coarse:min-h-11 coarse:px-3 coarse:text-body-lg text-compact text-app-text ' +
  'transition-colors hover:bg-app-hover ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

/** The longest of the words, in the trigger's own font: the rows are written in the same one. */
function longestLabel(trigger: HTMLElement, labels: string[]): number {
  const pen = document.createElement('canvas').getContext('2d');
  if (!pen) return 0;
  const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(trigger);
  pen.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
  return Math.max(0, ...labels.map((label) => pen.measureText(label).width));
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  placeholder = '-',
  align = 'left',
  className = '',
  wrap = false,
  testId,
  footer,
  onOpen,
  autoFocus = false,
}: SelectProps<T>) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  // On the phone the panel is a sheet over whatever asked for the choice: it
  // says what is being chosen and how to go back.
  const { isMobile } = useMobile();
  const [open, setOpen] = useState(false);
  // The list follows the trigger and its longest choice, as a native one does.
  // Measured when it OPENS, not at every render: a reflow per value is not worth it.
  const [size, setSize] = useState({ anchor: 0, longest: 0 });

  useEffect(() => {
    if (autoFocus) anchorRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const selected = options.find((o) => o.value === value);
  const rows = options.map((o, i) => (
    <Fragment key={o.value}>
    {o.group && o.group !== options[i - 1]?.group && (
      <div aria-hidden="true" className="px-3 pb-0.5 pt-2 text-mini font-medium text-app-text-tertiary">{o.group}</div>
    )}
    <button
      type="button"
      role="option"
      aria-selected={o.value === value}
      disabled={o.disabled}
      onClick={() => {
        setOpen(false);
        if (o.value !== value) onChange(o.value);
      }}
      className={`${POPOVER_ITEM} items-start disabled:cursor-not-allowed disabled:opacity-40`}
    >
      {/* Lo spunto occupa il suo posto ANCHE quando è invisibile: senza,
          le etichette non selezionate scorrerebbero a sinistra e la lista
          si riallineerebbe a ogni cambio di valore. */}
      <Check
        size={13}
        className={`mt-0.5 flex-shrink-0 ${o.value === value ? 'text-primary' : 'invisible'}`}
      />
      <span className="flex min-w-0 flex-col">
        <span className={o.value === value ? 'text-primary' : undefined}>{o.label}</span>
        {o.hint && (
          <span className="text-mini text-app-text-muted">{o.hint}</span>
        )}
      </span>
    </button>
    </Fragment>
  ));

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup={footer ? 'dialog' : 'listbox'}
        aria-label={ariaLabel}
        disabled={disabled}
        data-testid={testId}
        onClick={() => {
          if (!open) {
            const trigger = anchorRef.current;
            if (trigger) setSize({ anchor: trigger.getBoundingClientRect().width, longest: longestLabel(trigger, options.map((o) => o.label)) });
            onOpen?.();
          }
          setOpen((v) => !v);
        }}
        className={`${TRIGGER_BASE} ${className}`}
      >
        <span className={`min-w-0 flex-1 text-left ${wrap ? 'break-words' : 'truncate'}`}>{selected?.label ?? placeholder}</span>
        <ChevronDown size={13} className="flex-shrink-0 text-app-text-muted" />
      </button>
      <Menu
        open={open}
        anchorRef={anchorRef}
        onClose={() => setOpen(false)}
        align={align}
        // With a back row or commands the panel is more than its list.
        role={footer || isMobile ? 'dialog' : 'listbox'}
        ariaLabel={ariaLabel}
        // A command can carry a name of any length: at the trigger's width it broke letter by letter.
        width={footer ? 'list' : size}
      >
        {isMobile && <LevelBack title={ariaLabel} onBack={() => setOpen(false)} />}
        {footer || isMobile ? <div role="listbox" aria-label={ariaLabel}>{rows}</div> : rows}
        {footer?.(() => setOpen(false))}
      </Menu>
    </>
  );
}
