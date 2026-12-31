/**
 * THE BELL SAYS THINGS, NOT PLACES ON A DISK (HUBBR-06). The questions and titles of the bell are written by agents,
 * jobs and other apps: paths, file names, chat ids and Markdown come with them. Here they become words a person reads.
 * The row still opens the thing itself, where the whole text is.
 */
import './i18n-bell-words';

type Words = (key: string, vars?: Record<string, string | number>) => string;

const FILE_NAME = /\.(?:[cm]?[jt]sx?|json[lc]?|md|py|sh|rs|log|txt|ya?ml|toml|sql|db|plist|csv|html?|css|png|jpe?g|webp|svg|mp4|mov|webm|pdf|zip|tgz|gz)$/i;
/** From a slash, `~/` or a drive letter, at the start of a word: `and/or` and `24/7` are not paths, `https://` is an address. */
const PATH = /(^|[\s«"'(“])((?:~?\/[\w.@+-]+){2,}\/?|~\/[\w.@+-]+\/?|[A-Za-z]:\\[\w.@+\\-]+)/g;
const BARE_FILE = /(^|[\s«"'(“])([\w@+-][\w.@+-]*\.(?:[cm]?[jt]sx?|json[lc]?|md|py|sh|rs|log|txt|ya?ml|toml|sql|db|plist|csv|html|css))(?=$|[\s»"')”,;:!?]|\.(?:\s|$))/gi;
/** A chat's address in another app, a long account number, a uuid. */
const IDS = /\b[\w.-]+@(?:g\.us|s\.whatsapp\.net|lid|newsletter)\b|\b\d{15,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** A folder keeps its own name, in marks so that it fits any sentence; a file is «a file». */
function placeName(path: string, tr: Words): string {
  const name = path.replace(/[\\/.]+$/, '').split(/[\\/]/).at(-1) ?? '';
  return !name || FILE_NAME.test(name) ? tr('bell.text.file') : tr('bell.text.folder', { name });
}

export function bellText(raw: string, tr: Words): string {
  const text = raw
    // A label alone on its first line («Question while working:») says nothing the row does not.
    .replace(/^\s*[^\n:?]{3,40}:[ \t]*\n+/, '')
    .replace(/\*\*|`/g, '')
    .replace(PATH, (_all, before: string, path: string) => `${before}${placeName(path, tr)}${path.endsWith('.') ? '.' : ''}`)
    .replace(BARE_FILE, (_all, before: string) => `${before}${tr('bell.text.file')}`)
    .replace(IDS, '')
    // What an id leaves behind: empty brackets, two colons in a row, a colon after nothing.
    .replace(/\(\s*\)|\[\s*\]/g, '')
    .replace(/\s*:(?:\s*:)+/g, ':')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,;:.!?»)])(?=[\s)»"']|$)/g, '$1')
    .trim();
  return text || raw.trim();
}

/** The alert the server writes in English for a job that keeps failing: its name, and how many times in a row. */
export function repeatedFailure(detail: string): { name: string; times: number } | null {
  const m = /^(.+) has failed (\d+) times in a row$/.exec(detail.trim());
  return m ? { name: m[1]!, times: Number(m[2]) } : null;
}

const NOTICES: readonly { say: RegExp; key: string }[] = [
  { say: /^(.+) has failed (\d+) times in a row$/, key: 'bell.notice.failed' },
  { say: /^The job "(.+)" waits for you$/, key: 'bell.notice.jobWaits' },
  { say: /^The scheduled card "(.+)" is waiting for (?:you|your signature)$/, key: 'bell.notice.cardWaits' },
];

/** A notice of the server, in the reader's language when it is one of the sentences the server writes itself. */
export function serverNotice(title: string, tr: Words): string {
  for (const { say, key } of NOTICES) {
    const m = say.exec(title.trim());
    if (m) return tr(key, { name: m[1]!, n: m[2] ?? '' });
  }
  return title;
}
