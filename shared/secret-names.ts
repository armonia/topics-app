/**
 * The names that say a file may hold a key, a password or a session. One list
 * for the server, which waits for a gesture before it shows such a file, and
 * for the client, which keeps no copy of its text on the device.
 */

/** One component of a path that says it holds a secret. A false match costs a model call, nothing else. */
const SECRET_NAME = new RegExp(
  [
    String.raw`\.env|\.key|\.tfvars|kubeconfig|key.*\.json$|service[-_.]?account.*\.json$|token|secret|credential|passw|keychain`,
    String.raw`^\.(ssh|aws|gnupg|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|git|claude\.json)$`,
    String.raw`^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p8|p12|pfx|jks|asc|keystore|ovpn)`,
    String.raw`^auth\.json|^hosts\.yml$|^rclone\.conf$|_history$`,
  ].join("|"),
  "i",
);
const partsOf = (path: string): string[] => path.split(/[\\/]/);
export const namesSecret = (path: string): boolean => partsOf(path).some((name) => SECRET_NAME.test(name));

/** Folders whose every file is a key or a session. */
const SECRET_FOLDER = /^(\.(ssh|gnupg|aws|azure|kube|docker|password-store|topics-secrets|1password)|keychains|keyrings)$/i;
/** Whole names and shapes the reviewer of the agents does not look for. A key made by hand is often `id_` and a word. */
const SECRET_SHAPE = /^(\.git-credentials|\.credentials\.json|_netrc|daemon-state\.json|logins\.json|key4\.db|cookies|login data|id_[^.]+)$|\.(kdbx|mobileconfig|gpg)$/i;
const PUBLIC_SHAPE = /^\.env\.(example|sample|template)$|\.pub$/i;
/** Names that only describe a secret: source files and notes about tokens are read all day. What they say is judged when they open. */
const SOURCE_SHAPE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|swift|java|kt|c|h|cpp|css|scss|html|md|mdx|vue|svelte|sql|png|jpe?g|svg)$/i;
/** Words that hold «key» or «token» and are about something else. */
const HARMLESS_WORD = /key(?:board|bind|map|note|word|frame|stroke)|(?:mon|tur|hoc|don|whis)key|tokeni[sz]|secretar/gi;

/** `path` names one of the folders of keys, or a place inside one. */
export const inSecretFolder = (path: string): boolean => partsOf(path).some((part) => SECRET_FOLDER.test(part));

export const isSecretName = (name: string): boolean =>
  !PUBLIC_SHAPE.test(name) && (SECRET_SHAPE.test(name) || (!SOURCE_SHAPE.test(name) && namesSecret(name.replace(HARMLESS_WORD, ""))));

/** By the name and the place alone: what the file says is not read. */
export const mayHoldKeys = (path: string): boolean => inSecretFolder(path) || isSecretName(partsOf(path).at(-1)!);
