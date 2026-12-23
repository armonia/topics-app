import { useEffect, useState, useRef } from 'react';
import { ShieldCheck, ShieldOff, ClipboardList, Check } from 'lucide-react';
import { Menu } from '../Shared/Menu';
import type { AutonomyLevel } from '../../types';

/**
 * Quanto può fare da sé questa chat — nel composer, SEMPRE in vista.
 *
 * Stava solo nel modale delle impostazioni, dietro un tasto destro su una tab:
 * un permesso che decide se l'agente può toccare i tuoi file, raggiungibile per
 * caso. Ed era stato tolto di proposito da questa superficie quando non faceva
 * niente («un controllo che appare impostato e non fa niente è peggio di un
 * controllo assente», chat.spec.ts). Adesso fa: decide `--permission-mode`
 * della sessione CLI, quindi torna dov'è la mano di chi scrive.
 *
 * Il livello si legge SEMPRE, anche chiuso: è il punto: la differenza fra «fa e
 * basta» e «prima chiede» non si scopre aprendo un menu.
 */
/**
 * Le tre icone sono UNA SCALA, e prima non lo erano.
 *
 * «Agisce» portava un lampo — che in questa app vuol dire velocità, ed era il
 * terzo lampo con il terzo significato nella stessa riga del composer — e
 * «Nessun freno» portava uno scudo SPUNTATO, cioè il segno della protezione
 * proprio sul livello che la toglie: il glifo diceva il contrario della voce.
 *
 * Adesso i tre glifi raccontano una cosa sola, quanta rete c'è sotto: il piano
 * da approvare, lo scudo dei permessi, lo scudo tolto.
 */
const LEVELS: { value: AutonomyLevel; label: string; short: string; desc: string; icon: typeof ShieldCheck }[] = [
  {
    value: 'auto-apply',
    label: 'Agisce',
    short: 'Agisce',
    desc: 'Legge, scrive ed esegue senza chiedere. È il modo normale di lavorare.',
    icon: ShieldCheck,
  },
  {
    value: 'ask',
    label: 'Propone prima',
    short: 'Propone',
    desc: 'Scrive un piano e aspetta il tuo Approva sopra il campo di testo. Non tocca niente finché non dici di sì.',
    icon: ClipboardList,
  },
  {
    value: 'yolo',
    label: 'Nessun freno',
    short: 'Libero',
    desc: 'Come «agisce», ma senza nessuna barriera di permessi. Serve raramente.',
    icon: ShieldOff,
  },
];

export function AutonomyPicker({ value, onChange, openRef }: {
  value: AutonomyLevel | null | undefined;
  onChange: (level: AutonomyLevel) => void;
  /** Filled with the door a typed `/permissions` opens (CMDUI-02): the panel, with the focus on the current level. */
  openRef?: React.RefObject<(() => void) | null>;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Un topic senza scelta AGISCE — è l'invariante che la migration 081 ha
  // rimesso in piedi; qui si limita a mostrarla per quello che è.
  const current = LEVELS.find((l) => l.value === value) ?? LEVELS[0];
  const Icon = current.icon;

  useEffect(() => {
    if (!openRef) return;
    openRef.current = () => setOpen(true);
    return () => { openRef.current = null; };
  });

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid="composer-autonomy"
        data-level={current.value}
        onClick={() => setOpen((o) => !o)}
        title={`Autonomia: ${current.label} · ${current.desc}`}
        // Il nome accessibile diceva solo «Agisce»: fuori contesto non è il nome
        // di niente. Chi ascolta sente adesso di che cosa è il livello — ed è
        // anche l'unico modo di agganciarlo dal ruolo, che è come si distingue
        // il composer VISIBILE da quello di una pane nascosta (l'albero di
        // accessibilità la esclude, un selettore CSS no).
        aria-label={`Autonomia: ${current.label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`h-7 coarse:h-11 px-2 inline-flex items-center gap-1 rounded-lg text-mini font-medium transition-colors ${
          current.value === 'ask'
            ? 'text-amber-600 dark:text-amber-400 bg-amber-500/10 hover:bg-amber-500/20'
            : 'text-app-text-tertiary hover:text-app-text hover:bg-app-hover'
        }`}
      >
        <Icon size={13} className="flex-shrink-0" />
        <span>{current.short}</span>
      </button>
      <Menu
        open={open}
        anchorRef={triggerRef}
        onClose={() => setOpen(false)}
        // The composer sits at the foot of the pane.
        side="top"
        width="list"
        ariaLabel={`Autonomia: ${current.label}`}
        initialFocus="checked"
        testId="composer-autonomy-panel"
        className="overflow-y-auto"
      >
          {LEVELS.map((l) => {
            const LIcon = l.icon;
            const active = l.value === current.value;
            return (
              <button
                key={l.value}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                data-testid={`composer-autonomy-${l.value}`}
                onClick={() => { onChange(l.value); setOpen(false); }}
                className={`w-full text-left px-3 py-1.5 coarse:py-3 flex items-start gap-2 transition-colors ${
                  active ? 'bg-app-hover' : 'hover:bg-app-hover'
                }`}
              >
                <LIcon size={13} className="mt-0.5 flex-shrink-0 text-app-text-muted" />
                <span className="min-w-0 flex-1">
                  <span className="block text-compact font-medium text-app-text">{l.label}</span>
                  <span className="block text-mini text-app-text-muted leading-snug">{l.desc}</span>
                </span>
                {active && <Check size={13} className="mt-0.5 flex-shrink-0 text-primary" />}
              </button>
            );
          })}
      </Menu>
    </div>
  );
}
