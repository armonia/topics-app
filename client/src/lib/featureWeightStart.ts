/**
 * The inventory of what holds memory, out of the start of the app: its sources
 * bring the history of the sites and the residency of the pages with them, and
 * nobody reads it before the Performance page or an armed probe.
 *
 * Asked for while the app is idle in EVERY window, never only on demand: loading
 * the history of the sites is also what drops the secrets an old version saved.
 */
let ready: Promise<void> | null = null;

async function load(): Promise<void> {
  const { registerFeatureWeightSources } = await import('./featureWeightSources');
  registerFeatureWeightSources();
}

export function loadFeatureWeightSources(): Promise<void> {
  // A failure is forgotten: the next one to ask tries again.
  ready ??= load().catch((error) => { ready = null; throw error; });
  return ready;
}
