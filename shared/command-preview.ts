/**
 * HOW MUCH OF A COMMAND LEAVES THE SERVER: the one threshold of the three ways
 * a command reaches a client (the history of a chat, the strip of the work under
 * it, the card in progress). The server never reads a command into words; the
 * client does (`shared/shell-reading.ts`), and what counts in a chain is often
 * far in.
 *
 * Measured on 20,793 real commands, how many read differently from the whole:
 * 24.5% at 512 characters, 11.4% at 1,024, 4.9% at 2,048, which costs 269 bytes
 * more a command.
 */
export const COMMAND_PREVIEW_CHARS = 2_048;

/** The command among a tool's arguments, cut to what travels and with its lines (a heredoc is told by them), or `null` when there is none. */
export function commandPreview(input: unknown): string | null {
  const { command } = (input ?? {}) as { command?: unknown };
  return typeof command === 'string' ? command.trim().slice(0, COMMAND_PREVIEW_CHARS) || null : null;
}
