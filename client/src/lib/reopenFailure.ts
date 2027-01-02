/** Why a closed chat stays closed, in the words of its tab: the server's own when it gave any. */
export function reopenFailure(tr: (key: string, vars?: Record<string, string>) => string, reason: string | undefined): string {
  return reason ? tr('chat.reopenRefused', { reason }) : tr('chat.reopenFailed');
}
