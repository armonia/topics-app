/** The folder no agent opens: Topics keeps it for itself. There is one for what it signs in with, and others for
 * the texts of the person's files while it saves or copies them. */
export const TOPICS_SECRET_FOLDER = ".topics-secrets";

/**
 * The same, in the words of the Claude CLI. Its Read, Grep and Glob then skip the
 * folder by themselves in every permission mode (measured on 2.1.354): a search that
 * starts above it goes on, and nobody is asked.
 */
export const TOPICS_SECRET_CLI_RULE = `Read(//**/${TOPICS_SECRET_FOLDER}/**)`;

/** Reserved server credentials are never project files, including on
 * case-insensitive filesystems. Check both the requested and real paths.
 * The fold is the one of `protected-app-data.ts`: APFS takes more spellings of a
 * name for the same one than `toLowerCase` does. */
export function isTopicsSecretPath(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((part) => part.normalize("NFKC").toUpperCase().toLowerCase() === TOPICS_SECRET_FOLDER);
}
