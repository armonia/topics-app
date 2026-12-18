/**
 * Detached DOM that stays alive: who removed a subtree and still holds it.
 *
 * WHY IT EXISTS. Card f63aed23: the WebContent of the desktop window grows by
 * about 1.5 GB in three hours of use. The `heap` census of that process, read
 * at 19:53 and 21:57 of the same session, counts 4,478 `SVGPathElement` but
 * only 350 SVG path renderers, 4,124 `HTMLSpanElement` against 346 text
 * renderers: four elements in five have no renderer. Either they sit in hidden
 * panes (by design, bounded by the residency cap) or they were REMOVED from the
 * document and something in JS still points at them. `domCensus` only sees the
 * attached half, and WebKit gives a page no heap snapshot without the Web
 * Inspector, so the detached half was invisible from inside the app.
 *
 * HOW. A MutationObserver sees every subtree that leaves the document. For the
 * big ones (at least `minNodes` elements: a pane, a message list, a drawer, not
 * a tooltip) it keeps a WeakRef and a label: the nearest `data-testid` of the
 * parent it left, plus its own. A WeakRef does not keep the node alive, so the
 * probe does not cause the leak it measures. At every sample the tracker counts
 * the roots that are still alive, still detached, and older than `graceMs`
 * (long enough for several GC cycles): those are retained by somebody, and the
 * label says whose subtree they were.
 *
 * WHAT IT DOES NOT PROVE. A root alive after the grace period may still be
 * collected later (GC timing is not ours to drive). That is why the report is a
 * TIME SERIES inside the heap probe: retained roots that keep piling up across
 * an hour are a leak, a handful that come and go are GC lag.
 */

/** The slice of a DOM element the tracker reads. Injectable for the tests. */
export interface TrackedNode {
  readonly isConnected: boolean;
  getElementsByTagName(tag: string): { length: number };
}

export interface DetachedOwner {
  /** How many retained detached roots carry this label. */
  roots: number;
  /** Elements under those roots, measured when they were removed. */
  nodes: number;
  /** Age in minutes of the oldest of them. */
  oldestMin: number;
}

export interface DetachedReport {
  /** Roots currently in the tracking table (alive or not yet swept). */
  tracked: number;
  /** Roots alive, detached and older than the grace period. */
  retained: number;
  /** Elements under the retained roots. */
  retainedNodes: number;
  /** Retained roots evicted because the table was full (a lower bound grows). */
  evicted: number;
  /** Retained roots grouped by label, heaviest first, top `TOP_OWNERS`. */
  perOwner: Record<string, DetachedOwner>;
}

interface Entry {
  ref: WeakRef<TrackedNode>;
  label: string;
  nodes: number;
  removedAt: number;
}

export interface DetachedTrackerOptions {
  /** Smallest subtree worth tracking, in elements. Default 20. */
  minNodes?: number;
  /** Table size; the oldest entry goes when it is full. Default 2000. */
  cap?: number;
  /** How old a detached root must be before it counts as retained. Default 60 s. */
  graceMs?: number;
  /** Injectable clock for the tests. */
  now?: () => number;
}

const TOP_OWNERS = 12;

export class DetachedTracker {
  private readonly entries: Entry[] = [];
  private readonly minNodes: number;
  private readonly cap: number;
  private readonly graceMs: number;
  private readonly now: () => number;
  private evicted = 0;

  constructor(opts: DetachedTrackerOptions = {}) {
    this.minNodes = opts.minNodes ?? 20;
    this.cap = opts.cap ?? 2000;
    this.graceMs = opts.graceMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** Called for every subtree root that left the document. */
  record(node: TrackedNode, label: string): void {
    const nodes = node.getElementsByTagName('*').length + 1;
    if (nodes < this.minNodes) return;
    if (this.entries.length >= this.cap) {
      this.sweep();
      if (this.entries.length >= this.cap) {
        this.entries.shift();
        this.evicted += 1;
      }
    }
    this.entries.push({ ref: new WeakRef(node), label, nodes, removedAt: this.now() });
  }

  /** Drops the roots that were collected or put back into the document. */
  private sweep(): void {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const node = this.entries[i].ref.deref();
      if (!node || node.isConnected) this.entries.splice(i, 1);
    }
  }

  report(): DetachedReport {
    this.sweep();
    const t = this.now();
    const owners = new Map<string, DetachedOwner>();
    let retained = 0;
    let retainedNodes = 0;
    for (const e of this.entries) {
      if (t - e.removedAt < this.graceMs) continue;
      retained += 1;
      retainedNodes += e.nodes;
      const ageMin = Math.round((t - e.removedAt) / 60_000);
      const o = owners.get(e.label) ?? { roots: 0, nodes: 0, oldestMin: 0 };
      o.roots += 1;
      o.nodes += e.nodes;
      o.oldestMin = Math.max(o.oldestMin, ageMin);
      owners.set(e.label, o);
    }
    const top = [...owners.entries()].sort((a, b) => b[1].nodes - a[1].nodes).slice(0, TOP_OWNERS);
    return {
      tracked: this.entries.length,
      retained,
      retainedNodes,
      evicted: this.evicted,
      perOwner: Object.fromEntries(top),
    };
  }
}

/**
 * `where>what`: the nearest test id above the parent the subtree left, and the
 * subtree's own test id.
 *
 * Without either, the label used to be `?>div`, and in the three hour run that
 * was the heaviest owner of all (9 roots, 7,139 elements) with nothing saying
 * whose they were. Each side now carries one more clue. With no test id above
 * it, the parent names itself (`?body`, `?div#root`): a portal root and a
 * layout cell are different suspects. With no test id of its own, the subtree
 * names the first one INSIDE it (`div{chat-message-list}`, what it held) and
 * its first `data-` attribute (`div[data-card-ghost]`: the copies made for an
 * exit or a flight carry one, and have their test ids stripped).
 */
export function detachedLabel(parent: Node | null, removed: Element): string {
  const parentEl = parent && 'closest' in parent ? (parent as Element) : null;
  const owner = parentEl?.closest('[data-testid]')?.getAttribute('data-testid');
  const where = owner ?? (parentEl ? `?${parentEl.tagName.toLowerCase()}${parentEl.id ? `#${parentEl.id}` : ''}` : '?');
  return `${where}>${describeRemoved(removed)}`.slice(0, 120);
}

function describeRemoved(removed: Element): string {
  const own = removed.getAttribute('data-testid');
  if (own) return own;
  const inner = removed.querySelector('[data-testid]')?.getAttribute('data-testid');
  const data = removed.getAttributeNames().find((name) => name.startsWith('data-'));
  return `${removed.tagName.toLowerCase()}${inner ? `{${inner}}` : ''}${data ? `[${data}]` : ''}`;
}

/**
 * Watches `root` for removed subtrees and feeds them to `tracker`.
 * Returns the function that stops watching.
 */
export function observeDetached(root: Node, tracker: DetachedTracker): () => void {
  if (typeof MutationObserver === 'undefined' || typeof WeakRef === 'undefined') return () => {};
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.removedNodes) {
        if (n.nodeType !== 1) continue;
        // A node moved elsewhere is removed and re-added in the same batch:
        // it is connected again by now, and the sweep drops it anyway.
        if ((n as Element).isConnected) continue;
        tracker.record(n as Element, detachedLabel(r.target, n as Element));
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });
  return () => observer.disconnect();
}
