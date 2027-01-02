/**
 * Un runtime minimo di hook, per i test che devono guardare un RE-RENDER.
 *
 * PERCHE' ESISTE. In questo progetto jsdom/happy-dom non sono dipendenze (e' una
 * scelta dichiarata in mezza dozzina di test: `Shared/Select.test.tsx`,
 * `Board/ThreadRuns.test.tsx`, `lib/haptics.test.ts`), quindi l'unico montaggio
 * disponibile e' `renderToStaticMarkup`. Quello monta UNA volta e basta: non
 * esiste un secondo render, e senza secondo render non si possono osservare le
 * due cose che questo file serve a osservare — l'identita' di un context value
 * fra un render e il successivo, e un `useEffect` che si ri-arma perche' la sua
 * dipendenza cambia identita' a ogni giro. Sono guasti di RE-RENDER: per
 * definizione un renderer a colpo singolo non li vede.
 *
 * COME. React 19 risolve ogni hook attraverso un unico slot condiviso
 * (`React.__CLIENT_INTERNALS_….H`): e' cosi' che react-dom/server sostituisce il
 * dispatcher a react-dom/client. Qui si mette il nostro, e le `useState` /
 * `useEffect` che i componenti importano da 'react' finiscono qui dentro senza
 * bisogno di mockare il modulo (un mock di modulo, in questo repo, e' gia'
 * sopravvissuto al file che lo installava).
 *
 * COSA NON FA, ed e' deliberato: NESSUNA BAILOUT. Questo renderer richiama ogni
 * componente della sottochiave a ogni giro — non implementa `React.memo`, non
 * implementa il taglio dei consumatori di context. Non e' una mancanza da
 * colmare: un renderer scritto da chi scrive il test non puo' essere l'arbitro
 * di «React avrebbe saltato questo componente», o il test finirebbe per provare
 * la fedelta' del finto invece del codice vero (cfr. «asserzioni che non possono
 * fallire»). Quindi i test qui sopra NON contano le invocazioni: contano quante
 * IDENTITA' distinte di un valore un consumatore ha visto, che e' esattamente
 * l'input su cui React decide se svegliarlo, ed e' una misura del codice sotto
 * test e non di questo file.
 *
 * Un hook non implementato ALZA. Meglio un rosso che dice «manca useReducer» che
 * un verde ottenuto da un finto compiacente.
 */
import * as React from 'react';

const REACT_PORTAL = Symbol.for('react.portal');
const INTERNALS_KEY = '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE';

interface DispatcherSlot { H: unknown }

function dispatcherSlot(): DispatcherSlot {
  const slot = (React as unknown as Record<string, DispatcherSlot | undefined>)[INTERNALS_KEY];
  if (!slot || !('H' in slot)) {
    throw new Error(`reactHarness: React ${React.version} non espone ${INTERNALS_KEY}.H. Il runtime degli hook e' cambiato.`);
  }
  return slot;
}

interface Slot {
  value: unknown;
  deps?: readonly unknown[];
  create?: () => (() => void) | void;
  cleanup?: (() => void) | void;
}

interface Fiber {
  slots: Slot[];
  children: Map<string, Fiber>;
}

function newFiber(): Fiber {
  return { slots: [], children: new Map() };
}

/** Le chiavi con cui un context si puo' presentare. React 19 rende il Context
 *  stesso renderizzabile (`<Ctx value>`), e i bundle piu' vecchi passano da
 *  `Ctx.Provider`: si indicizza su entrambe, cosi' il lookup non dipende da
 *  quale delle due forme ha scritto il componente. */
function contextKeys(x: unknown): unknown[] {
  const o = x as { Provider?: unknown; _context?: unknown } | null;
  const keys: unknown[] = [x];
  if (o && typeof o === 'object') {
    if (o.Provider && o.Provider !== x) keys.push(o.Provider);
    if (o._context && o._context !== x) keys.push(o._context);
  }
  return keys;
}

const MEMO_TYPE = Symbol.for('react.memo');

function isMemo(type: unknown): type is { type: unknown } {
  return typeof type === 'object' && type !== null && (type as { $$typeof?: unknown }).$$typeof === MEMO_TYPE;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true;
  return false;
}

/** Il risultato di un giro: cosa e' stato disegnato e cosa e' passato dai provider. */
export interface RenderPass {
  /** I `value` di ogni `<X.Provider value={…}>` incontrato, in ordine di albero. */
  providerValues: unknown[];
  /** Tutto il testo dei nodi host, concatenato. */
  text: string;
  /**
   * The HOST nodes drawn (`input`, `button`, `form`…), in tree order.
   *
   * They answer the two questions `text` alone cannot: what is WRITTEN in a
   * field (the value is a prop, not a child) and what happens when it is used
   * (`onSubmit`, `onClick`). With no DOM this is the only way to observe them,
   * and it is still the real code that produced them: nothing is simulated
   * here, what is read is what the component returned.
   */
  hosts: HostNode[];
  /** The function components drawn, with what their parent passed them: for one whose body needs a real DOM. */
  components: { name: string; props: Record<string, unknown> }[];
}

export interface HostNode {
  type: string;
  props: Record<string, unknown>;
}

export interface Harness {
  /** Un re-render dall'alto, come quando il genitore si ri-renderizza. */
  rerender(): void;
  /** L'esito dell'ultimo giro. */
  last(): RenderPass;
  /** Tutti i giri, dal mount in poi. */
  passes(): RenderPass[];
  unmount(): void;
  /** Runs `fn` with its state updates batched into ONE render, as React does
   *  for an event handler. Without it every setState renders on its own, and
   *  a handler that sets the order and then the focus is seen half-done. */
  batch(fn: () => void): void;
  /** Every call to a `useState` setter since the mount, the ones that change
   *  nothing included. Real React 19 keeps a bailed-out update in the hook's
   *  queue until the component renders again, so a setter called per socket
   *  frame is a cost even when this harness renders nothing for it. */
  stateWrites(): number;
}

/**
 * Monta `element` e restituisce il controller. Gli effetti girano subito dopo il
 * giro (come `useLayoutEffect`, non differiti): senza un loop di eventi vero
 * l'unico ordine sensato e' quello sincrono, e nessuno dei casi coperti qui
 * dipende dal rinvio.
 */
/** What a test may ask of the bench beyond the plain mount. */
interface MountOptions {
  /** A stand-in for the DOM node of a host element with a `ref`: attached on mount, out of the document on unmount. */
  node?: (type: string) => { isConnected: boolean };
  /** After the first pass every effect is cleaned up and run again with its node still in the document, as `StrictMode` does in dev. */
  strict?: boolean;
}

export function mount(element: React.ReactNode, { node: makeNode, strict = false }: MountOptions = {}): Harness {
  const root = newFiber();
  const passList: RenderPass[] = [];
  let disposed = false;
  let rendering = false;
  let dirty = false;
  let batching = false;

  const attached = new Map<string, { ref: { current: unknown }; node: { isConnected: boolean } }>();

  // Effetti da eseguire alla fine del giro corrente.
  let pending: Array<{ slot: Slot; create: () => (() => void) | void }> = [];

  let cursor: { fiber: Fiber; index: number } | null = null;

  /** Valori di context attivi lungo il ramo che si sta percorrendo. */
  const live = new Map<unknown, unknown>();

  const nextSlot = (): Slot => {
    if (!cursor) throw new Error('reactHarness: hook chiamato fuori da un render');
    const { fiber } = cursor;
    const i = cursor.index++;
    let slot = fiber.slots[i];
    if (!slot) {
      slot = { value: undefined };
      fiber.slots[i] = slot;
    }
    return slot;
  };

  const scheduleRender = (): void => {
    if (disposed) return;
    if (rendering || batching) { dirty = true; return; }
    runUntilQuiet();
  };

  const useEffectImpl = (create: () => (() => void) | void, deps?: readonly unknown[]): void => {
    const slot = nextSlot();
    const first = slot.value !== 'armed';
    if (first || depsChanged(slot.deps, deps)) {
      slot.deps = deps;
      slot.value = 'armed';
      pending.push({ slot, create });
    }
  };

  let idCounter = 0;
  let writes = 0;
  const dispatcher = {
    useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void] {
      const slot = nextSlot();
      if (slot.value === undefined) {
        const first = typeof initial === 'function' ? (initial as () => S)() : initial;
        const set = (next: S | ((prev: S) => S)): void => {
          writes += 1;
          const pair = slot.value as [S, unknown];
          const value = typeof next === 'function' ? (next as (prev: S) => S)(pair[0]) : next;
          if (Object.is(value, pair[0])) return;
          slot.value = [value, set];
          scheduleRender();
        };
        slot.value = [first, set];
      }
      return slot.value as [S, (next: S | ((prev: S) => S)) => void];
    },
    useRef<T>(initial: T): { current: T } {
      const slot = nextSlot();
      if (slot.value === undefined) slot.value = { current: initial };
      return slot.value as { current: T };
    },
    // A stable id per slot, the shape React gives (`:r0:`), enough for label wiring.
    useId(): string {
      const slot = nextSlot();
      if (slot.value === undefined) slot.value = `:r${idCounter++}:`;
      return slot.value as string;
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const slot = nextSlot();
      if (slot.value === undefined || depsChanged(slot.deps, deps)) {
        slot.deps = deps;
        slot.value = { v: factory() };
      }
      return (slot.value as { v: T }).v;
    },
    useCallback<T>(fn: T, deps?: readonly unknown[]): T {
      return dispatcher.useMemo(() => fn, deps);
    },
    // No concurrent scheduler in this harness: the deferred value is the value.
    useDeferredValue<T>(value: T): T {
      return value;
    },
    useEffect: useEffectImpl,
    useLayoutEffect: useEffectImpl,
    useInsertionEffect: useEffectImpl,
    useSyncExternalStore<T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T): T {
      const value = getSnapshot();
      const latest = dispatcher.useRef({ value, getSnapshot });
      latest.current = { value, getSnapshot };
      // As React does: told of a change, it draws again only if the snapshot is another one.
      useEffectImpl(() => subscribe(() => {
        if (!Object.is(latest.current.getSnapshot(), latest.current.value)) scheduleRender();
      }), [subscribe]);
      return value;
    },
    useDebugValue(): void { /* no-op, come in produzione fuori dai devtools */ },
    useContext<T>(context: React.Context<T>): T {
      // I Provider vengono onorati (vedi `live`), ma NON producono bailout: chi
      // legge viene comunque richiamato a ogni giro. Il valore che riceve, pero',
      // e' quello vero — ed e' la sua IDENTITA' il dato che i test guardano.
      for (const key of contextKeys(context)) {
        if (live.has(key)) return live.get(key) as T;
      }
      return (context as unknown as { _currentValue: T })._currentValue;
    },
  };

  const unimplemented = new Proxy(dispatcher as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop];
      throw new Error(`reactHarness: hook non implementato (${String(prop)}). Implementalo qui invece di aggirarlo.`);
    },
  });

  const walk = (node: React.ReactNode, path: string, fiber: Fiber, pass: RenderPass): void => {
    if (node === null || node === undefined || typeof node === 'boolean') return;
    if (typeof node === 'string' || typeof node === 'number') {
      pass.text += String(node);
      return;
    }
    if (Array.isArray(node)) {
      // As in React, a `key` is the child's identity and its position is not: a row that
      // leaves a list must not hand its state to the one that slides into its place.
      node.forEach((child, i) => walk(child as React.ReactNode, React.isValidElement(child) && child.key !== null ? `${path}.$` : `${path}.${i}`, fiber, pass));
      return;
    }
    // A portal (`createPortal`, a popover drawn into <body>) is still this
    // tree: its children render with this component's state and context.
    if (typeof node === 'object' && (node as { $$typeof?: unknown }).$$typeof === REACT_PORTAL) {
      walk((node as { children?: React.ReactNode }).children, `${path}/portal`, fiber, pass);
      return;
    }
    if (!React.isValidElement(node)) return;
    if (node.key !== null) path += `[${node.key}]`;
    const props = node.props as { children?: React.ReactNode; value?: unknown };
    // A `memo` component is its inner component, called on every pass like
    // every other one here (no bailout, see above). Unwrapped, it used to fall
    // through to the children walk and draw nothing, without an error.
    const type = isMemo(node.type) ? node.type.type : node.type;

    if (typeof type === 'function') {
      const name = (type as { displayName?: string; name?: string }).displayName ?? (type as { name?: string }).name ?? 'anonymous';
      pass.components.push({ name, props: props as Record<string, unknown> });
      const key = `${path}:${name}`;
      let child = fiber.children.get(key);
      if (!child) { child = newFiber(); fiber.children.set(key, child); }
      const prevCursor = cursor;
      cursor = { fiber: child, index: 0 };
      let out: React.ReactNode;
      try {
        // A class (an error boundary) draws from a fresh instance: its state does not outlive the pass.
        const drawn = type as { prototype?: { render?: unknown } };
        out = drawn.prototype?.render
          ? new (type as unknown as new (p: unknown) => { render(): React.ReactNode })(props).render()
          : (type as (p: unknown) => React.ReactNode)(props);
      } finally {
        cursor = prevCursor;
      }
      walk(out, `${key}/`, child, pass);
      return;
    }

    // Provider: il `value` e' il dato su cui React decide chi svegliare, quindi
    // si registra — ed e' quello che i consumatori del ramo leggeranno.
    if (typeof type === 'object' && type !== null && 'value' in props) {
      pass.providerValues.push(props.value);
      const keys = contextKeys(type);
      const saved = keys.map((k) => [k, live.has(k), live.get(k)] as const);
      for (const k of keys) live.set(k, props.value);
      walk(props.children, `${path}/c`, fiber, pass);
      for (const [k, had, prev] of saved) { if (had) live.set(k, prev); else live.delete(k); }
      return;
    }
    if (typeof type === 'string') {
      pass.hosts.push({ type, props: props as Record<string, unknown> });
      const ref = (props as { ref?: unknown }).ref;
      if (makeNode && ref && typeof ref === 'object' && !attached.has(path)) {
        const held = { ref: ref as { current: unknown }, node: makeNode(type) };
        held.ref.current = held.node;
        attached.set(path, held);
      }
    }
    walk(props.children, `${path}/c`, fiber, pass);
  };

  const flushEffects = (): void => {
    const queue = pending;
    pending = [];
    for (const { slot, create } of queue) {
      if (typeof slot.cleanup === 'function') slot.cleanup();
      slot.create = create;
      slot.cleanup = create();
    }
  };

  const renderOnce = (): void => {
    const pass: RenderPass = { providerValues: [], text: '', hosts: [], components: [] };
    rendering = true;
    const slot = dispatcherSlot();
    const prev = slot.H;
    slot.H = unimplemented;
    try {
      walk(element, '', root, pass);
    } finally {
      slot.H = prev;
      rendering = false;
    }
    passList.push(pass);
    flushEffects();
  };

  const runUntilQuiet = (): void => {
    let guard = 0;
    do {
      dirty = false;
      renderOnce();
      if (++guard > 50) throw new Error('reactHarness: render loop (50 giri): un setState in catena non converge');
    } while (dirty);
  };

  runUntilQuiet();

  const teardown = (fiber: Fiber): void => {
    for (const slot of fiber.slots) if (typeof slot.cleanup === 'function') slot.cleanup();
    for (const child of fiber.children.values()) teardown(child);
  };
  const setUpAgain = (fiber: Fiber): void => {
    for (const slot of fiber.slots) if (slot.create) slot.cleanup = slot.create();
    for (const child of fiber.children.values()) setUpAgain(child);
  };
  // React empties the refs before the cleanups, in the rehearsal and at the real end.
  const detach = (): void => { for (const { ref } of attached.values()) ref.current = null; };

  if (strict) {
    detach();
    teardown(root);
    for (const { ref, node } of attached.values()) ref.current = node;
    setUpAgain(root);
  }

  return {
    rerender: () => { if (!disposed) runUntilQuiet(); },
    last: () => passList[passList.length - 1]!,
    passes: () => passList,
    unmount: () => { if (disposed) return; disposed = true; for (const { node } of attached.values()) node.isConnected = false; detach(); teardown(root); },
    batch: (fn) => {
      batching = true;
      try { fn(); } finally { batching = false; }
      if (dirty && !disposed) runUntilQuiet();
    },
    stateWrites: () => writes,
  };
}
