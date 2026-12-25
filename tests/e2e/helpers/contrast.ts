/**
 * La MISURA del contrasto, in un posto solo.
 *
 * Questo metodo era nato dentro `board-theme.spec.ts` e ne esisteva già una
 * seconda copia in `empty-state.spec.ts`: due sorgenti per la stessa aritmetica,
 * che è il modo in cui un cancello smette in silenzio di misurare quello che
 * crede. Sta qui perché ora serve a un terzo posto — l'albero dei file e la
 * barra di stato — e perché un cancello sul contrasto lo si PUNTA su nodi
 * nuovi, non lo si riscrive.
 *
 * Due cose non ovvie, entrambe pagate una volta:
 *
 * · IL COLORE LO NORMALIZZA IL BROWSER, non una regex. `getComputedStyle` non
 *   restituisce sempre `rgb()`: per la palette interna di Tailwind v4 torna
 *   `oklch(0.97 0 0)`, e una regex su `rgba?\(` lo leggeva come [0,0,0,0] —
 *   nero trasparente. Con quella lettura il controllo della Board dava 21:1 in
 *   chiaro (nero su bianco) invece di ~1:1: il test giurava che una superficie
 *   illeggibile fosse a posto. Un canvas 1×1 accetta qualunque sintassi CSS che
 *   il browser sappia parsare e restituisce RGBA veri, alpha compresa.
 *
 * · GLI SFONDI SI COMPOSITANO risalendo gli antenati fino al primo OPACO. Un
 *   chip `bg-white/10` non ha un fondo suo: quello che l'occhio vede sotto il
 *   testo è la pila, e misurare contro il colore dichiarato del nodo darebbe un
 *   numero che non esiste su nessuno schermo.
 *
 * Le due funzioni girano NEL browser (Playwright ne serializza il sorgente):
 * non devono riferirsi a niente di questo modulo, per questo l'aritmetica è
 * ripetuta dentro entrambe invece di stare in un aiutante condiviso.
 */
import type { Locator, Page } from "@playwright/test";

export interface ContrastReading {
  /** Rapporto WCAG 2.1 fra il colore del testo e lo sfondo compositato. */
  ratio: number;
  /** Il colore del testo, in rgb() (fra quadre la sintassi originale, se altra). */
  color: string;
  /** Lo sfondo effettivo, cioè quello che l'occhio vede sotto il testo. */
  bg: string;
}

/**
 * Contrasto WCAG 2.1 fra il testo di un elemento e il primo sfondo OPACO
 * risalendo gli antenati.
 */
export async function contrastOf(page: Page, selector: string, index = 0): Promise<ContrastReading> {
  return page.evaluate(([sel, i]: [string, number]) => {
    const el = document.querySelectorAll(sel)[i];
    if (!el) throw new Error(`nessun elemento #${i} per il selettore ${sel}`);

    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const ctx = probe.getContext("2d", { willReadFrequently: true })!;
    const parse = (s: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = s; // se `s` è impresentabile resta "#000": lo vediamo dal contrasto
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const effectiveBg = (start: Element): [number, number, number] => {
      const stack: [number, number, number, number][] = [];
      let node: Element | null = start;
      while (node) {
        const [r, g, b, a] = parse(getComputedStyle(node).backgroundColor);
        if (a > 0) {
          stack.push([r, g, b, a]);
          if (a >= 1) break;
        }
        node = node.parentElement;
      }
      // Nessuno sfondo opaco trovato: il fondo pagina fa da base.
      let [br, bg_, bb] = [255, 255, 255];
      for (let i = stack.length - 1; i >= 0; i--) {
        const [r, g, b, a] = stack[i];
        br = r * a + br * (1 - a);
        bg_ = g * a + bg_ * (1 - a);
        bb = b * a + bb * (1 - a);
      }
      return [br, bg_, bb];
    };
    const lum = (r: number, g: number, b: number) => {
      const f = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };

    const cs = getComputedStyle(el);
    const [cr, cg, cb] = parse(cs.color);
    const [br, bg_, bb] = effectiveBg(el);
    const l1 = lum(cr, cg, cb);
    const l2 = lum(br, bg_, bb);
    return {
      ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05),
      color: `rgb(${Math.round(cr)}, ${Math.round(cg)}, ${Math.round(cb)})${cs.color.startsWith("rgb") ? "" : ` [${cs.color}]`}`,
      bg: `rgb(${Math.round(br)}, ${Math.round(bg_)}, ${Math.round(bb)})`,
    };
  }, [selector, index] as [string, number]);
}

/**
 * Solo lo sfondo effettivo di un elemento, in [r,g,b]. Serve a misurare la
 * VISIBILITÀ di un rialzo — un chip contro il suo genitore — dove il testo non
 * c'entra: là il numero è la distanza fra due fondi, non un rapporto WCAG.
 */
export async function effectiveBgOf(page: Page, selector: string): Promise<[number, number, number]> {
  return page.evaluate((sel: string) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`nessun elemento per ${sel}`);
    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const ctx = probe.getContext("2d", { willReadFrequently: true })!;
    const parse = (s: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = s;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const stack: [number, number, number, number][] = [];
    let node: Element | null = el;
    while (node) {
      const [r, g, b, a] = parse(getComputedStyle(node).backgroundColor);
      if (a > 0) {
        stack.push([r, g, b, a]);
        if (a >= 1) break;
      }
      node = node.parentElement;
    }
    let [br, bgc, bb] = [255, 255, 255];
    for (let i = stack.length - 1; i >= 0; i--) {
      const [r, g, b, a] = stack[i];
      br = r * a + br * (1 - a);
      bgc = g * a + bgc * (1 - a);
      bb = b * a + bb * (1 - a);
    }
    return [br, bgc, bb] as [number, number, number];
  }, selector);
}

/**
 * Rapporto WCAG 2.1 fra due colori GIÀ compositati. Gira in Node, non nella
 * pagina: serve alla grafica — un pallino di stato — dove i due termini sono
 * due SFONDI (`effectiveBgOf` del pallino e del suo contenitore) e non un testo
 * contro il suo fondo.
 */
export function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const lum = ([r, g, bl]: [number, number, number]) => {
    const f = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(bl);
  };
  const l1 = lum(a);
  const l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Le due soglie di WCAG 2.1, col nome del motivo per cui sono due.
 * Testo normale: 4,5:1 (AA). Grafica e componenti d'interfaccia — un pallino di
 * stato, il tratto di un'icona — 3:1, perché una forma si riconosce con meno
 * contrasto di quanto ne serva a leggere una parola.
 */
export const AA_TESTO = 4.5;
export const AA_GRAFICA = 3;

/**
 * The contrast of an element's ink AS PAINTED, against the ground right under
 * it. Unlike `contrastOf` it also composes `opacity`, its own and its
 * ancestors': a chip dimmed as a group declares a good colour and paints a grey.
 */
export async function paintedContrast(leaf: Locator): Promise<number> {
  const { ink, ground } = await leaf.evaluate((el) => {
    type Rgb = [number, number, number];
    const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
    const mix = (under: Rgb, over: Rgb, a: number) => under.map((c, i) => over[i]! * a + c * (1 - a)) as Rgb;
    const lay = (under: Rgb, css: string): Rgb => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return mix(under, [r!, g!, b!], a! / 255);
    };
    const chain: Element[] = [];
    for (let node: Element | null = el; node; node = node.parentElement) chain.unshift(node);
    const paint = (i: number, under: Rgb, withInk: boolean): Rgb => {
      if (i === chain.length) return withInk ? lay(under, getComputedStyle(el).color) : under;
      const cs = getComputedStyle(chain[i]!);
      return mix(under, paint(i + 1, lay(under, cs.backgroundColor), withInk), Number(cs.opacity));
    };
    return { ink: paint(0, [255, 255, 255], true), ground: paint(0, [255, 255, 255], false) };
  });
  return contrastRatio(ink, ground);
}

/** The two breathers of `index.css`, held at the top of their keyframes. */
const PULSE_PEAK = `.animate-awaiting-attention::after { animation: none !important; opacity: 0.22 !important }
.animate-awaiting-pulse::after { animation: none !important; opacity: 0.14 !important }`;

/**
 * The contrast that reaches the screen: the pixel farthest from the ground, in
 * the drawing itself. A hairline of 11px is mostly antialiasing, so a dimmed
 * ink can pass on paper and still be a smudge. Read at the PEAK of the fills'
 * pulse, a white veil over the text as well, which is the worst it gets; the ground is the most frequent color of the box.
 */
export async function drawnContrast(leaf: Locator): Promise<number> {
  const png = (await leaf.screenshot({ animations: "disabled", style: PULSE_PEAK })).toString("base64");
  const shades = await leaf.page().evaluate(async (data) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const ctx = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const { data: px } = ctx.getImageData(0, 0, image.width, image.height);
    const seen = new Map<string, number>();
    for (let i = 0; i < px.length; i += 4) { const key = `${px[i]},${px[i + 1]},${px[i + 2]}`; seen.set(key, (seen.get(key) ?? 0) + 1); }
    return [...seen].sort((a, b) => b[1] - a[1]).map(([key]) => key.split(",").map(Number) as [number, number, number]);
  }, png);
  return Math.max(...shades.map((c) => contrastRatio(c, shades[0]!)));
}
