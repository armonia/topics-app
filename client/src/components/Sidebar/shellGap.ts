/**
 * shellGap - "the version you read is not the version the updater updates".
 *
 * The version on screen is the CLIENT's, and it is right: a client-only hot
 * deploy has to be readable the moment it lands.
 *
 * What that number never says is that the native shell - the thing the updater
 * actually replaces - is a DIFFERENT number. Measured on the machine that
 * builds the app: installed shell 2.2.179, bundle in `public/` 2.2.211, repo
 * `package.json` 2.2.214. The person reads 2.2.214, concludes they are current,
 * and the updater toast offering "a new version" reads as a bug in the toast.
 * The toast is right; the number beside it was the incomplete fact.
 *
 * So the page keeps the client number AND names the shell one whenever the two
 * disagree (`SettingsPage/help/ShellFact`). Same shape as `bundleDrift`: a comparison, no direction, and a
 * missing fact is not a divergence.
 */

export interface ShellGap {
  /** The client bundle version on screen. */
  client: string;
  /** The native shell binary version, the one an update replaces. */
  shell: string;
}

/**
 * Whether the native shell disagrees with the client, given both facts.
 *
 * `desktop` false means there is no shell at all (web / mobile browser): the
 * question does not exist there and a `false` answer is not a "no divergence",
 * it is "not applicable".
 */
export function shellGap(
  clientVersion: string | undefined,
  shellVersion: string | undefined,
  opts: { desktop?: boolean } = {},
): ShellGap | null {
  if (opts.desktop === false) return null;

  const client = (clientVersion ?? '').trim();
  const shell = (shellVersion ?? '').trim();

  // A missing fact is not a divergence. `0.0.0` is a shrug, not a version (see
  // the BAKED_VERSION note in server/routes/status.ts).
  if (!client || !shell) return null;
  if (client === '0.0.0' || shell === '0.0.0') return null;

  return client === shell ? null : { client, shell };
}
