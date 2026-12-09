/**
 * The label of the login this process reads (the one Topics runs on), set by
 * every quota-sampler round. A leaf module on purpose: quota-readings needs it
 * and is imported by provider-hold, so taking it from quota-sampler closed an
 * import cycle back through usage-window.
 */
let activeLabel: string | null = null;

export const activeQuotaAccount = (): string | null => activeLabel;

export function setActiveQuotaAccount(label: string | null): void {
  activeLabel = label;
}
