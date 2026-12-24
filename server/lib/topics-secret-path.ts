/** The folder no door opens. Topics keeps its credentials in one, and in others the
 * texts of the person's files while it saves or copies them: a file in there may
 * hold a key under any name, so the folder says it for all of them. */
export const TOPICS_SECRET_FOLDER = ".topics-secrets";

/** Reserved server credentials are never project files, including on
 * case-insensitive filesystems. Check both the requested and real paths. */
export function isTopicsSecretPath(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((part) => part.toLowerCase() === TOPICS_SECRET_FOLDER);
}
