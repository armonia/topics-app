import { isDirectProviderName } from "./direct-endpoints";
import { engineMaker, modelMaker } from "./modelMaker";

/**
 * The name a provider is shown by. The server puts it in the providers
 * snapshot (`server/providers/snapshot-manager.ts`); the client needs it too
 * for a provider the snapshot does not list (not connected here, yet declared
 * by a topic), or it shows the bare id: «codex» instead of «Codex» (CMDUI-06).
 *
 * Names not in the table come from the ACP agents (`ACP_AGENTS`): (a) the
 * lookup goes through `hasOwnProperty`, or an agent called `toString` would
 * give back a FUNCTION instead of a string, and (b) `gemini` shows as `Gemini`
 * instead of all lower-case among proper names.
 */
const PROVIDER_LABELS: Record<string, string> = {
  // The canonical names of the model selector revision of 2026-10-04 (§7):
  // the selector's headings and the providers level write the same name,
  // and «OpenAI» alone is the company, not the key.
  claude: "Claude API",
  "claude-code": "Claude Code",
  codex: "Codex",
  openai: "OpenAI API",
  gemini: "Gemini CLI",
  jcode: "jcode",
  muse: "Muse",
  topics: "Topics",
};

export function providerLabel(name: string): string {
  if (Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, name)) {
    return PROVIDER_LABELS[name]!;
  }
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Billed per call on an API key: its cost is real money. Every other provider runs on a plan or on a machine, where a price in dollars is nobody's bill. */
const METERED_PROVIDERS: ReadonlySet<string> = new Set(["claude", "openai"]);

export function isMeteredProvider(name: string | null | undefined): boolean {
  return !!name && METERED_PROVIDERS.has(name);
}

/** The work took from a Claude account's week: a GPT turn, an API key or a direct endpoint did not, whatever its list price. */
export function onClaudePlan(provider: string | null | undefined, model: string | null | undefined): boolean {
  const name = provider ?? "";
  if (isMeteredProvider(name) || isDirectProviderName(name)) return false;
  return (model ? modelMaker(model, { name }).id : engineMaker(name)) === "anthropic";
}
