/**
 * Minimal window/localStorage/document for bun tests of modules that touch the
 * browser at load. Partial on purpose: left behind at the end of a file it
 * flips the `typeof window === 'undefined'` guards of later files in the same
 * sharded process (e.g. useMobile -> getComputedStyle), so pair it with
 * `uninstallFakeWindow` in `afterAll`.
 */
export function installFakeWindow(): void {
  const store: Record<string, string> = Object.create(null);
  const storageApi = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
  };
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: storageApi,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as unknown as { localStorage: unknown }).localStorage = storageApi;
  (globalThis as unknown as { document: unknown }).document = { visibilityState: "visible" };
}

/** Restore bun's baseline (no DOM globals). */
export function uninstallFakeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
  delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  delete (globalThis as unknown as { document?: unknown }).document;
}
