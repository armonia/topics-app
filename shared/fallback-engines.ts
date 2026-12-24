/** The engines a card may fall back to when its plan is spent. The order here is the built-in one. */
export const FALLBACK_ENGINES = ["claude", "codex", "jcode"] as const;

export type FallbackEngine = (typeof FALLBACK_ENGINES)[number];

export const isFallbackEngine = (e: unknown): e is FallbackEngine => (FALLBACK_ENGINES as readonly unknown[]).includes(e);
