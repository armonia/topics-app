/** The label of the login this process reads (the one Topics runs on), set by every sampler round. Leaf module: readers import it without pulling the sampler (and its provider chain) in. */
let activeLabel: string | null = null;

export const activeQuotaAccount = (): string | null => activeLabel;

export function setActiveQuotaAccount(label: string | null): void {
  activeLabel = label;
}
