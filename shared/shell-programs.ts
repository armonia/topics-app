/**
 * What the programs with a grammar of their own do with their words: Git and
 * GitHub, searches, tests and package managers, requests, databases, media,
 * and the code handed to an interpreter. One function per family, each from
 * the words of the command to a weighed act (`shell-act.ts`).
 */
import type { ShellStage } from './shell-split';
import { fileName, flagValue, folderName, isFlag, looksLikePath, named, onFiles, opaque, operands, readablePattern, short, valued, WEIGHT as W, type Weighed } from './shell-act';

const SEARCH_FLAGS = valued('-e -f -A -B -C -m -g --glob -t --type --include --exclude --exclude-dir -M --max-count -d -T -r --replace --sort');

/** `words[from]` is the first word after the program (`grep x`, `git grep x`). */
export function search(words: string[], from: number): Weighed {
  const recursive = words.some((w) => /^-\w*[rR]/.test(w));
  const args = [words[0]!, ...words.slice(from)];
  const explicit = flagValue(args, '-e', '--regexp');
  // For ripgrep `-r` replaces, for grep it is the recursion: it never takes the pattern away.
  const rest = operands(recursive ? args.filter((w) => !/^-[rR]$/.test(w)) : args, SEARCH_FLAGS);
  const pattern = explicit ?? rest.shift();
  if (!pattern || opaque(pattern.slice(0, 1)) && !/\w/.test(pattern)) return { key: 'searchSome', weight: W.search };
  const what = short(readablePattern(pattern));
  // `grep -v` shows a file without some lines: that is reading it.
  if (words.some((w) => /^-[a-zA-Z]*v[a-zA-Z]*$/.test(w)) && rest.length) return onFiles('read', rest, W.read);
  if (!what) return { key: 'searchSome', weight: W.search };
  const place = rest.find((w) => !w.startsWith(':') && !w.startsWith('/dev/') && folderName(w) !== undefined && !/^(HEAD|origin\/\w+|[0-9a-f]{7,40})$/.test(w));
  if (!place) return { key: 'search', what, weight: W.search };
  return { key: 'searchIn', what, where: /\.\w{1,6}$/.test(place) && !opaque(place) ? short(fileName(place)) : folderName(place), weight: W.search };
}

const GIT_FLAGS = valued('-C -c --git-dir --work-tree');
export function git(words: string[]): Weighed {
  let i = 1;
  while (i < words.length && isFlag(words[i]!)) i += GIT_FLAGS.has(words[i]!) ? 2 : 1;
  const sub = words[i] ?? '';
  const rest = words.slice(i);
  const ops = operands(rest, valued('-m -F -n --format -S -G --author --since -L -U -b -B'));
  const paths = rest.includes('--') ? rest.slice(rest.indexOf('--') + 1).filter((p) => !p.startsWith(':')) : [];
  const last = [...ops].reverse().find((o) => o !== 'origin')?.replace(/^origin\//, '');
  // A bare hash says nothing to a reader: the act alone does.
  const ref = last && /^[0-9a-f]{7,40}$/.test(last) ? undefined : last;
  const verb = rest[1] ?? '';
  switch (sub) {
    case 'commit': return named('commit', flagValue(rest, '-m', '--message', '-qm', '-am', '-aqm', '-qam')?.split('\n')[0], W.commit);
    case 'push': return named('push', ref === 'HEAD' ? undefined : ref?.split(':').pop()?.replace(/^refs\/heads\//, ''), W.publish);
    case 'merge': case 'pull': case 'rebase': return rest.includes('--abort') ? { key: 'gitUndo', weight: W.edit } : named('gitMerge', ref, W.commit - 1);
    case 'merge-tree': return { key: 'gitTryMerge', weight: W.test - 2 };
    case 'cherry-pick': return { key: 'gitPick', weight: W.commit - 1 };
    case 'revert': return { key: 'gitRevert', weight: W.commit - 1 };
    case 'add': return { key: 'gitAdd', weight: W.edit - 20 };
    case 'apply': case 'am': return { key: 'gitApply', weight: W.edit };
    case 'fetch': return { key: 'gitFetch', weight: W.gitRead - 14 };
    case 'clone': return named('gitClone', ops[0] && fileName(ops[0]).replace(/\.git$/, ''), W.install);
    case 'restore': return onFiles('gitRestore', paths.length ? paths : ops, W.edit - 6);
    case 'checkout': case 'switch':
      if (paths.length || (ref && /\.\w{1,5}$/.test(ref) && ref.includes('/'))) return onFiles('gitRestore', paths.length ? paths : [ref!], W.edit - 6);
      return named('gitSwitch', flagValue(rest, '-b', '-B', '-c') ?? ref, W.edit - 8);
    case 'stash': return { key: 'gitStash', weight: W.edit - 10 };
    case 'reset': case 'clean': return { key: 'gitUndo', weight: W.edit - 10 };
    case 'worktree':
      if (verb === 'add') return { key: 'worktreeAdd', weight: W.install };
      return verb === 'list' ? { key: 'worktreeList', weight: W.gitRead } : { key: 'worktreeRemove', weight: W.edit - 12 };
    case 'grep': return search(words, i + 1);
    case 'diff': case 'range-diff': case 'diff-tree': return paths.length ? onFiles('gitDiff', paths, W.gitRead + 3) : { key: 'gitDiffSome', weight: W.gitRead + 3 };
    case 'log': case 'shortlog': case 'reflog': case 'rev-list': return paths.length ? onFiles('gitLog', paths, W.gitRead) : { key: 'gitLogSome', weight: W.gitRead };
    case 'blame': return onFiles('gitLog', ops, W.gitRead);
    case 'show': {
      const file = ops.find((o) => /^[^:]*:.+/.test(o))?.replace(/^[^:]*:/, '');
      return file && !opaque(file) ? { key: 'read', what: short(fileName(file)), weight: W.read + 1 } : { key: 'gitShow', weight: W.gitRead + 1 };
    }
    case 'status': return { key: 'gitStatus', weight: W.gitRead - 4 };
    case 'branch': return rest.some((r) => /^-[dD]$/.test(r)) ? { key: 'gitBranchDelete', weight: W.edit - 12 } : { key: 'gitBranches', weight: W.gitRead - 6 };
    case 'ls-files': case 'ls-tree': case 'cat-file': return { key: 'listRepo', weight: W.list };
    default: return { key: 'gitSome', weight: W.gitRead - 12 };
  }
}

const GH_FLAGS = valued('-R --repo -q --jq --json -t --template -b --body -F --body-file --title -B --base -H --head -L --limit -s --state -w --workflow -f -X --method --job --ref -e -S --search --author -l --label');
export function gh(words: string[]): Weighed {
  const [area, verb, third] = operands(words, GH_FLAGS);
  const n = third && /^\d+$/.test(third) ? third : undefined;
  if (area === 'pr') {
    switch (verb) {
      case 'create': return { key: 'prCreate', weight: W.publish };
      case 'merge': return named('prMerge', n, W.publish);
      case 'checks': return named('prChecks', n, W.remoteRead + 1);
      case 'diff': return named('prDiff', n, W.remoteRead);
      case 'comment': case 'review': return named('prComment', n, W.edit);
      case 'edit': case 'ready': case 'close': case 'reopen': return named('prEdit', n, W.edit);
      case 'list': return { key: 'prList', weight: W.remoteRead - 2 };
      default: return named('prView', n, W.remoteRead);
    }
  }
  if (area === 'run' || area === 'workflow') {
    if (verb === 'rerun') return { key: 'ciRerun', weight: W.edit };
    if (verb === 'cancel') return { key: 'ciCancel', weight: W.edit };
    if (area === 'workflow' && verb === 'run') return { key: 'ciStart', weight: W.edit };
    return { key: words.some((w) => w.startsWith('--log')) ? 'ciLog' : 'ciRuns', weight: W.remoteRead };
  }
  if (area === 'issue') return verb === 'create' ? { key: 'issueCreate', weight: W.publish } : verb === 'comment' ? { key: 'issueComment', weight: W.edit } : { key: 'issueRead', weight: W.remoteRead };
  if (area === 'release') return { key: 'releaseRead', weight: W.remoteRead };
  if (area === 'search' && third) return { key: 'searchIn', what: short(third), where: 'GitHub', weight: W.search };
  if (area === 'api') {
    const path = verb ?? '';
    const writes = /^(POST|PUT|PATCH|DELETE)$/i.test(flagValue(words, '-X', '--method') ?? '');
    const pull = /\/(?:pulls|issues)\/(\d+)/.exec(path);
    if (/\/logs(\b|$)/.test(path)) return { key: 'ciLog', weight: W.remoteRead };
    if (/\/(actions|check-runs)\b/.test(path)) return { key: writes ? 'ciRerun' : 'ciRuns', weight: writes ? W.edit : W.remoteRead };
    if (pull && !writes) return { key: 'prView', what: pull[1], weight: W.remoteRead };
    return writes ? { key: 'githubWrite', weight: W.edit } : { key: 'githubRead', weight: W.remoteRead };
  }
  return { key: 'githubRead', weight: W.remoteRead - 6 };
}

const TESTY = /(^|[/.:_-])(tests?|e2e|spec|unit|check)([/.:_-]|$)/i;

/** What a package script's own name says it does: `test:e2e`, `build`, `typecheck`. */
export function scriptByName(name: string, args: readonly string[]): Weighed {
  const files = args.filter((a) => !isFlag(a) && !opaque(a) && looksLikePath(a));
  if (/(^|:)(type-?check|tsc|types)\b/i.test(name)) return { key: 'types', weight: W.test };
  if (/lint|format|fmt|prettier/i.test(name)) return { key: 'lint', weight: W.test };
  if (/(^|:)build/i.test(name)) return { key: 'build', weight: W.test + 1 };
  if (/^(dev|start|serve|preview)\b/i.test(name)) return { key: 'startServer', weight: W.run + 2 };
  if (/deploy|publish/i.test(name)) return { key: 'deploy', weight: W.publish };
  if (/^(test|e2e|unit)/i.test(name)) return files.length ? onFiles('test', files, W.test) : { key: 'testSome', weight: W.test };
  if (TESTY.test(name) || /^gates?\b/.test(name)) return { key: 'check', what: short(name), weight: W.test };
  return { key: 'run', what: short([name, args.find((a) => /^[a-z][\w:-]{1,20}$/i.test(a))].filter(Boolean).join(' ')), weight: W.run };
}

/** A script by file name: a test file is a test, `check-names.ts` is a check. */
export function scriptByFile(path: string, args: readonly string[] = []): Weighed {
  const name = fileName(path);
  if (/\.(test|spec)\.\w+$|^test_|_test\.\w+$/.test(name)) return { key: 'test', what: short(name), weight: W.test };
  if (/^(check|verify|lint)[-_.]/.test(name)) return { key: 'check', what: short(name), weight: W.test - 2 };
  // `job.sh start`: the word after it is part of what is run.
  const word = args.find((a) => /^[a-z][\w:-]{1,20}$/i.test(a));
  return { key: 'run', what: short(word ? `${name} ${word}` : name), weight: W.run };
}

const TEST_FLAGS = valued('-t --grep -g --project --workers --reporter -c --config --timeout --retries --filter -k -m --testNamePattern -n --maxWorkers --preload --shard --output --repeat-each --max-failures -j');
export function tests(words: string[]): Weighed {
  const files = operands(words, TEST_FLAGS).filter((w) => !opaque(w) && (looksLikePath(w) || TESTY.test(w)) && !/^(test|run)$/.test(w));
  if (files.length) return onFiles('test', files, W.test);
  const only = flagValue(words, '-t', '--grep', '-g', '--filter', '-k', '--testNamePattern');
  const what = only && !opaque(only) ? readablePattern(only) : '';
  return what ? { key: 'testNamed', what: short(what), weight: W.test } : { key: 'testSome', weight: W.test };
}

const IMAGE = /\.(png|jpe?g|webp|gif|heic|svg|tiff?|avif)$/i;
const VIDEO = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;
const AUDIO = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;

const FILE_IN_CODE = /['"`]([^'"`\n]{0,160}?[\w.@+-]+\.(?:tsx?|jsx?|mjs|cjs|py|rs|swift|css|html|md|jsonl?|sql|sh|ya?ml|toml|db|sqlite|log|txt|csv|png|jpe?g|webp|gif|mp4|pdf|xlsx?|astro|vue|svelte|kt|cpp|glsl|wgsl|ps1|vtt|srt))['"`]/g;

/** The code an interpreter gets inline: whether it changes files, and which one it is about. */
export function inlineCode(code: string, language: string): Weighed {
  if (/chromium|webkit\.launch|playwright|puppeteer|page\.goto/.test(code)) return { key: 'browserScript', weight: W.test - 4 };
  const files = [...code.matchAll(FILE_IN_CODE)].map((m) => m[1]!).filter((f) => !opaque(f));
  const writes = /\.write\(|write_text|write_bytes|writeFile|Bun\.write|\.save\(|savefig/.test(code);
  const image = files.filter((f) => IMAGE.test(f)).pop();
  if (image && /\bImage\b|cv2|sharp|\.save\(/.test(code)) return { key: 'image', what: short(fileName(image)), weight: W.media };
  if (writes) return onFiles('edit', [...new Set(files.map(fileName))], W.edit);
  if (files.length) return { key: 'analyse', what: short(fileName(files[0]!)), weight: W.query };
  if (/urlopen|requests\.|fetch\(/.test(code)) return { key: 'requestSome', weight: W.request };
  return { key: 'compute', what: language, weight: W.search + 2 };
}

const LANGUAGES: Record<string, string> = { python: 'Python', python3: 'Python', node: 'Node', bun: 'Bun', deno: 'Deno', ruby: 'Ruby', perl: 'Perl', osascript: 'AppleScript', swift: 'Swift', php: 'PHP' };

export function interpreter(program: string, words: string[], stage: ShellStage): Weighed {
  const language = LANGUAGES[program] ?? program;
  if (program === 'perl' && words.some((w) => /^-\w*i/.test(w))) return onFiles('edit', operands(words, valued('-e -pe -ne')).slice(words.some((w) => /^-\w*e$/.test(w)) ? 0 : 1), W.edit);
  if (words.includes('--test')) return tests(words);
  const code = flagValue(words, '-c', '-e', '--eval', '-p') ?? stage.heredoc;
  if (code !== undefined) return inlineCode(code, language);
  const module = flagValue(words, '-m');
  if (module) {
    if (/pytest|unittest/.test(module)) return tests(words.slice(words.indexOf(module)));
    if (module === 'http.server') return { key: 'startServer', weight: W.run + 2 };
    if (/^(venv|pip)$/.test(module)) return { key: 'installSome', weight: W.install };
    return { key: 'run', what: short(module), weight: W.run };
  }
  const [file, ...args] = operands(words, valued('-W -X --env-file -r --import --loader --config'));
  return file && !opaque(file) ? scriptByFile(file, args) : { key: 'compute', what: language, weight: W.search + 2 };
}

const REQUEST_FLAGS = valued('-H -X -d -o -m -w -u -A -b -c -F -T --data --data-raw --data-binary --max-time --connect-timeout --retry -e --resolve --request --header --output -O');
export function request(words: string[]): Weighed {
  const url = words.slice(1).find((w) => /^https?:\/\//.test(w)) ?? operands(words, REQUEST_FLAGS)[0];
  const method = flagValue(words, '-X', '--request')?.toUpperCase();
  const sends = method ? !/^(GET|HEAD)$/.test(method) : words.some((w) => /^(-d|--data\S*|-F|--json)$/.test(w));
  const saved = flagValue(words, '-o', '--output');
  const at = url ? /^(?:https?:\/\/)?([\w.-]+)(?::(\d+))?/.exec(url) : null;
  const weight = sends ? W.edit - 14 : W.request;
  if (!at || (opaque(url!.slice(0, 10)))) return { key: sends ? 'sendSome' : 'requestSome', weight };
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/.test(at[1]!)) return at[2] ? { key: sends ? 'sendLocal' : 'requestLocal', what: at[2], weight } : { key: sends ? 'sendSome' : 'requestSome', weight };
  const host = at[1]!.replace(/^www\./, '');
  if (!sends && ((saved && !saved.startsWith('/dev/')) || words.some((w) => /^-\w*O$/.test(w)))) return { key: 'download', what: short(host), weight: W.request + 4 };
  return { key: sends ? 'send' : 'request', what: short(host), weight };
}

export function database(words: string[], stage: ShellStage): Weighed {
  const sql = [...words.slice(1), stage.heredoc ?? ''].join(' ');
  const write = /\b(?:insert\s+into|update|delete\s+from|alter\s+table|create\s+table|drop\s+table)\s+["'`]?(\w+)/i.exec(sql);
  if (write && !/\bselect\b/i.test(sql.slice(0, write.index))) return { key: 'dbWrite', what: write[1], weight: W.edit };
  const table = [...sql.matchAll(/\bfrom\s+["'`]?(\w+)/gi)].map((m) => m[1]!).find((t) => !/^(json_each|json_tree|pragma\w*|sqlite_master|select)$/i.test(t));
  return named('dbRead', table, W.query);
}

export function media(words: string[]): Weighed {
  const files = words.slice(1).filter((w) => IMAGE.test(w) || VIDEO.test(w) || AUDIO.test(w));
  const last = files[files.length - 1];
  if (/^(ffprobe|identify)$/.test(words[0]!)) return named('mediaRead', last && fileName(last), W.read + 2);
  const key = last && VIDEO.test(last) ? 'video' : last && AUDIO.test(last) ? 'audio' : 'image';
  return named(key, last && !opaque(last) ? fileName(last) : undefined, W.media);
}
