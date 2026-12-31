/**
 * THE FIGURES ON THE USER CARD, each one an icon, a value and a sentence.
 *
 * 18/12, asked: show clearly on the user bar what the percentage and the
 * number after it are. A bare «1.9 GB 12%» was two numbers without a
 * subject. Each figure now has a glyph that says its kind (a memory stick, a
 * processor, the frame-rate curve) and a tooltip plus accessible name that say
 * it in a sentence (`loadFigures`). The menu's «Performance and agents» tail
 * mounts the same chips, so a figure reads the same in both places.
 *
 * ── THE FRAME RATE COSTS NOTHING MORE THAN IT DID ──────────────────────────
 * The sparkline reads `useFpsHistory`, the ring buffer of the one shared
 * monitor (`lib/fpsMonitor`) that `useLoadSampler` already keeps subscribed
 * for the published load. It does NOT call `requestActive`: the continuous 1 Hz
 * cadence keeps a `requestAnimationFrame` loop running every frame, which is
 * the cost the monitor's resting cadence (a 0.4 s burst every ~4.4 s, paused
 * whenever the window is hidden or unfocused) exists to avoid. The curve is
 * therefore made of resting samples, a real reading each, one every few
 * seconds; the performance level still switches to 1 Hz while it is open.
 */
import { Cpu, MemoryStick } from 'lucide-react';
import { useFpsHistory } from '../../lib/fpsMonitor';
import type { SystemLoad } from '../../state/systemLoad';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import SYSTEM_ROW_IT from '../../lib/i18n-system-row-it';
import SYSTEM_ROW_EN from '../../lib/i18n-system-row-en';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { cpuFigure, fpsFigure, memoryFigure, type Figure, type FpsTone } from './loadFigures';

addCatalogue('it', SYSTEM_ROW_IT);
addCatalogue('en', SYSTEM_ROW_EN);

const GLYPH = 11;

function FigureChip({ figure, testId, icon: Icon, labelled, onOpen }: {
  figure: Figure;
  testId: string;
  icon: typeof Cpu;
  /** False inside a host that carries its own tooltip (the menu tail, whose
   *  hover lists what holds the memory): the sentence stays as the accessible
   *  name, the native tooltip is the host's. */
  labelled: boolean;
  /** Where the figure itself leads. The host is a button already, so this is a
   *  place for the pointer inside it and not a second button: the keyboard
   *  gets there from the menu the host opens. */
  onOpen?: () => void;
}) {
  return (
    <span
      data-testid={testId}
      role="img"
      aria-label={figure.label}
      title={labelled ? figure.label : undefined}
      onClick={onOpen && ((e) => { e.stopPropagation(); onOpen(); })}
      // The place is as tall as the card, not as the eleven pixels of the digits.
      className={`flex flex-shrink-0 items-center gap-0.5 ${onOpen ? 'relative rounded-xs before:absolute before:-inset-x-0.5 before:-inset-y-2.5 hover:text-app-text hover:underline underline-offset-2' : ''}`}
    >
      <Icon size={GLYPH} aria-hidden="true" className="flex-shrink-0 opacity-80" />
      <span aria-hidden="true">{figure.text}</span>
    </span>
  );
}

/** Memory and CPU of Topics, app and server. `onMemory`: the memory leads to what holds it, and its sentence says so. */
export function LoadFigureChips({ load, onMemory }: { load: SystemLoad | null; onMemory?: () => void }) {
  const tr = useT();
  const held = memoryFigure(load, tr);
  const memory = held && onMemory ? { ...held, label: `${held.label}. ${tr('userBar.memoryOpens')}` } : held;
  const cpu = cpuFigure(load, tr);
  return (
    <>
      {memory && <FigureChip figure={memory} testId="figure-memory" icon={MemoryStick} labelled onOpen={onMemory} />}
      {cpu && <FigureChip figure={cpu} testId="figure-cpu" icon={Cpu} labelled />}
    </>
  );
}

/** The memory alone, for a row that says one thing. Its host carries the tooltip. */
export function MemoryFigureChip({ load }: { load: SystemLoad | null }) {
  const figure = memoryFigure(load, useT());
  return figure && <FigureChip figure={figure} testId="figure-memory" icon={MemoryStick} labelled={false} />;
}

const SPARK_W = 14;
const SPARK_H = 10;

function toneClass(tone: FpsTone): string {
  if (tone === 'lagging') return DANGER_TEXT;
  if (tone === 'slow') return WARNING_TEXT;
  return '';
}

/**
 * The frame rate, with its recent history as the glyph. The curve IS the icon:
 * a separate one beside it would spend twelve pixels of a 236px card to say
 * what the curve already shows.
 */
export function FpsFigureChip() {
  const tr = useT();
  const figure = fpsFigure(useFpsHistory(), tr);
  if (!figure) return null;
  // Scale to the display's own top (60, or more on a faster panel) so a flat
  // healthy line sits at the top and a drop reads as a dip.
  const top = Math.max(60, ...figure.samples);
  // One sample is a flat line, not a single point a polyline cannot draw.
  const values = figure.samples.length === 1 ? [figure.samples[0]!, figure.samples[0]!] : figure.samples;
  const n = values.length;
  const points = values
    .map((v, i) => {
      const x = (i / (n - 1)) * SPARK_W;
      // Drawn between y=1 and y=SPARK_H-2, clear of the baseline.
      const y = SPARK_H - 2 - (Math.max(0, v) / top) * (SPARK_H - 3);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <span
      data-testid="figure-fps"
      data-tone={figure.tone}
      role="img"
      aria-label={figure.label}
      title={figure.label}
      className={`flex flex-shrink-0 items-center gap-0.5 ${toneClass(figure.tone)}`}
    >
      {/* THE CURVE GOES FIRST WHEN ROOM RUNS OUT (18/12): under 224 px of
          card content (the 248 column: 236 wide, 220 inside its padding) it
          steps aside, the value and its unit stay; from the 256 column (228
          inside) it is drawn.
          A faint baseline under it, so a steady 60, a flat line at the top,
          still reads as a chart and not as a dash. */}
      <svg
        data-testid="figure-fps-sparkline"
        width={SPARK_W}
        height={SPARK_H}
        viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
        aria-hidden="true"
        className="hidden flex-shrink-0 @userbar-curve:block"
      >
        <line x1={0} y1={SPARK_H - 0.5} x2={SPARK_W} y2={SPARK_H - 0.5} stroke="currentColor" strokeWidth={1} opacity={0.3} />
        <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.25} strokeLinejoin="round" strokeLinecap="round" opacity={0.85} />
      </svg>
      <span aria-hidden="true">{figure.text}</span>
      {/* The unit, because a bare 60 beside two other numbers was the exact
          «what is this number» of the report. */}
      <span aria-hidden="true" className="text-mini text-app-text-tertiary">fps</span>
    </span>
  );
}
