/**
 * WHAT A SHELL COMMAND DOES, read from the command itself: no model, no
 * network, a fraction of a millisecond, so it is on screen with the command.
 *
 * An agent writes chains (`cd x; A=…; git fetch; sed -n 1,80p f; bun test f`),
 * so the reading goes in three steps: split the script into the programs it
 * runs (`shell-split.ts`), turn each into an ACT, a verb and what it acts on
 * (`shell-programs.ts` for the ones with a grammar of their own), and keep the
 * act that counts (`WEIGHT`). `cd`, `echo` and assignments never win; loops,
 * wrappers (`tool -- command`), `bash -c '…'` and `ssh host '…'` are read
 * through to what they run.
 *
 * It gives keys and objects, not words: the words are `doing.*` in the
 * client's catalogues, one list for every surface that says what an agent does.
 */
import { FUNCTION_MARK, splitShell, type ShellStage } from './shell-split';
import { fileName, flagValue, folderName, isFlag, looksLikePath, named, NONE, onFiles, opaque, operands, short, strongest, valued, WEIGHT as W, type Act, type Weighed } from './shell-act';
import { database, gh, git, interpreter, media, request, scriptByFile, scriptByName, search, tests } from './shell-programs';

export interface ShellReading extends Act {
  /** The second thing worth saying, when the command does two. */
  then?: Act;
  /** The machine it runs on, for a command inside `ssh`. */
  host?: string;
}

const MAX_DEPTH = 3;

const words = (s: string): ReadonlySet<string> => new Set(s.split(' '));
/** Programs that say nothing about the work: they prepare, print or trim. */
const SILENT = words('cd echo printf export set true false : exit return local declare unset pwd date source . break continue shift read trap test [ [[ ]] type which whoami hostname alias shopt ulimit umask fi esac done } { wait disown pushd popd seq basename dirname readlink realpath uname id tty yes clear mktemp let eval touch chmod chown sort uniq cut tr tee column fold rev paste less more for case function in');
/** Words in front of a program that are not it: the program is what follows. */
const PREFIXES = words('sudo time nohup exec nice timeout gtimeout caffeinate then do else if elif while until ! command builtin env stdbuf ionice setsid arch');
const PREFIXES_WITH_VALUES = words('nice timeout gtimeout caffeinate env stdbuf ionice arch');
/** Programs whose own grammar uses `--`: what follows it is an operand, not a command. */
const OWN_DASHES = words('git rg grep egrep npm pnpm yarn bun npx bunx cargo rm sed cat ls cp mv mkdir kill pkill pgrep ps node python3 python jq head tail trash diff swift gh playwright vitest wc find curl make tsc bash sh zsh test');

/** The same act for a whole family of programs: what they are for, whatever their words. */
const FAMILIES: ReadonlyArray<readonly [string, Weighed]> = [
  ['tsc vue-tsc mypy pyright', { key: 'types', weight: W.test }],
  ['eslint biome ruff prettier oxlint stylelint shellcheck swiftlint rustfmt gofmt', { key: 'lint', weight: W.test }],
  ['swiftc gcc clang rustc xcodegen esbuild webpack rollup tsup', { key: 'build', weight: W.test + 1 }],
  ['ps pgrep lsof top uptime vm_stat sysctl htop free iostat sample memory_pressure nproc spindump nettop powermetrics', { key: 'processes', weight: W.list + 4 }],
  ['kill pkill killall', { key: 'kill', weight: W.process - 8 }],
  ['journalctl log', { key: 'logs', weight: W.read + 4 }],
  ['dig ping nslookup nc netstat traceroute networkQuality ifconfig networksetup tailscale', { key: 'network', weight: W.read }],
  ['defaults plutil security codesign spctl mdls sw_vers system_profiler pmset ioreg crontab scutil', { key: 'system', weight: W.read }],
  ['df', { key: 'disk', weight: W.list + 6 }],
  ['sleep', { key: 'wait', weight: W.wait }],
];
const FAMILY = new Map(FAMILIES.flatMap(([names, act]) => names.split(' ').map((n) => [n, act] as const)));

const TEST_RUNNERS = words('vitest jest pytest mocha ava');
const COMPILED = words('cargo go swift dotnet gradle gradlew mvn');
const SEARCHERS = words('rg grep egrep fgrep ag ack zgrep ugrep');
const INTERPRETERS = words('python python3 node deno ruby perl osascript php');
const PRINTERS = words('cat head tail bat nl strings xxd hexdump');

/** `npm`, `pnpm`, `yarn`, `bun` and the runners that start a package's own program. */
function packageManager(ws: string[], stage: ShellStage, depth: number): Weighed {
  const program = ws[0]!;
  const sub = operands(ws, valued('--cwd -C --filter --dir --prefix -w -p --package --with --python'))[0] ?? '';
  const rest = sub ? ws.slice(ws.indexOf(sub, 1) + 1) : [];
  if (/^(npx|bunx|uvx)$/.test(program)) return sub ? runs([sub.replace(/(?!^)@[\w.^~-]+$/, ''), ...rest], stage, depth) : { key: 'run', what: program, weight: W.run };
  if (/^(x|exec|dlx)$/.test(sub)) { const inner = rest[0] === '--' ? rest.slice(1) : rest; return inner.length ? runs(inner, stage, depth) : { key: 'run', what: program, weight: W.run }; }
  if (/^(i|install|add|ci|update|up|upgrade)$/.test(sub)) return named('install', operands(['', ...rest]).slice(0, 2).join(', ') || undefined, W.install);
  if (/^(remove|rm|uninstall|un)$/.test(sub)) return { key: 'uninstall', weight: W.install };
  if (/^(run|run-script)$/.test(sub)) {
    const name = operands(['', ...rest])[0];
    if (!name || opaque(name)) return { key: 'run', what: program, weight: W.run };
    const args = rest.slice(rest.indexOf(name) + 1);
    return looksLikePath(name) ? scriptByFile(name, args) : scriptByName(name, args);
  }
  if (/^(test|t)$/.test(sub)) return tests(['', ...rest]);
  if (sub === 'publish') return { key: 'deploy', weight: W.publish };
  if (/^(view|info|ls|list|outdated|why|audit|pm)$/.test(sub)) return { key: 'packages', weight: W.gitRead };
  if (program === 'bun' && (stage.heredoc !== undefined || ws.some((w) => /^(-e|-p|--eval)$/.test(w)))) return interpreter('bun', ws, stage);
  if (!sub || opaque(sub)) return { key: 'run', what: program, weight: W.run };
  return looksLikePath(sub) ? scriptByFile(sub, rest) : scriptByName(sub, rest);
}

function shell(ws: string[], stage: ShellStage, depth: number): Weighed {
  const files = operands(ws);
  if (ws.includes('-n')) return named('inspect', files[0] && fileName(files[0]), W.test - 4);
  const at = ws.findIndex((w) => /^-\w*c$/.test(w));
  const code = at > 0 ? ws[at + 1] : stage.heredoc;
  if (code !== undefined) return depth < MAX_DEPTH ? strongest(readActs(code, depth + 1)) : { key: 'runSome', weight: W.run };
  return files[0] && !opaque(files[0]) ? scriptByFile(files[0], files.slice(1)) : { key: 'runSome', weight: W.run };
}

function ssh(ws: string[], stage: ShellStage, depth: number): Weighed {
  const rest = operands(ws, valued('-o -p -i -l -L -R -D -J -F'));
  const host = rest[0] && !opaque(rest[0]) ? short(rest[0].replace(/^.*@/, '')) : undefined;
  const script = rest.slice(1).join(' ') || stage.heredoc;
  const act = script && depth < MAX_DEPTH ? strongest(readActs(script, depth + 1)) : NONE;
  if (act.weight > W.nothing) return { ...act, ...(host ? { host } : {}) };
  return named('ssh', host, W.remoteRead);
}

/** The programs that move, read or list files, and the few with one rule of their own. */
function plain(program: string, ws: string[], stage: ShellStage, depth: number): Weighed | null {
  const ops = operands(ws, /^(scp|rsync)$/.test(program) ? valued('-o -P -i -l -e -F --exclude --include') : undefined);
  switch (program) {
    case 'git': return git(ws);
    case 'gh': return gh(ws);
    case 'npm': case 'pnpm': case 'yarn': case 'bun': case 'npx': case 'bunx': case 'uvx': return packageManager(ws, stage, depth);
    case 'playwright': case 'cypress': return ws[1] === 'install' ? { key: 'installSome', weight: W.install } : /^(test|run)$/.test(ws[1] ?? '') ? tests(ws.slice(1)) : { key: 'browserScript', weight: W.test - 4 };
    case 'vite': case 'next': case 'astro': return ws.includes('build') ? { key: 'build', weight: W.test + 1 } : ws[1] === 'check' ? { key: 'types', weight: W.test } : { key: 'startServer', weight: W.run + 2 };
    case 'make': case 'just': case 'task': case 'turbo': return ops[0] ? scriptByName(ops[0], ops.slice(1)) : { key: 'build', weight: W.test + 1 };
    case 'xcodebuild': return ws.some((w) => w.startsWith('test')) ? { key: 'testSome', weight: W.test } : { key: 'build', weight: W.test + 1 };
    case 'xcrun': return ws[1] === 'simctl' ? { key: 'simulator', weight: W.run } : runs(ws.slice(1), stage, depth);
    case 'pip': case 'pip3': case 'uv': case 'brew': case 'apt': case 'apt-get': case 'gem': case 'pod': {
      if (program === 'uv' && ops[0] === 'run') return runs(ws.slice(ws.indexOf('run') + 1).filter((w, i, all) => !isFlag(w) && !isFlag(all[i - 1] ?? '')), stage, depth);
      if (/^(list|info|search|show|outdated|freeze)$/.test(ops[0] ?? '')) return { key: 'packages', weight: W.gitRead };
      return named('install', ops.slice(ops[0] === 'pip' ? 2 : 1).join(', ') || undefined, W.install);
    }
    case 'wrangler': case 'vercel': case 'netlify': case 'fly': case 'flyctl': case 'firebase':
      if (ws.includes('deploy') || ws.includes('--prod')) return { key: 'deploy', weight: W.publish };
      if (ws[1] === 'd1') return database(ws, stage);
      return ws[1] === 'dev' ? { key: 'startServer', weight: W.run + 2 } : ws[1] === 'tail' ? { key: 'logs', weight: W.read + 4 } : { key: 'cloud', what: program, weight: W.remoteRead };
    case 'bash': case 'sh': case 'zsh': return shell(ws, stage, depth);
    case 'ssh': return ssh(ws, stage, depth);
    case 'scp': case 'rsync': case 'cp': case 'ditto': case 'ln': return onFiles('copy', ops.slice(0, Math.max(1, ops.length - 1)), W.edit - 14);
    case 'mv': return onFiles('move', ops.slice(0, Math.max(1, ops.length - 1)), W.edit - 8);
    case 'rm': case 'trash': case 'rmdir': case 'unlink': return onFiles('remove', ops, W.edit - 22);
    case 'mkdir': return onFiles('mkdir', ops, W.list - 3);
    case 'tar': case 'zip': case 'unzip': case 'gzip': case 'gunzip': case 'zstd': case 'xz': return { key: /^(un|gun)/.test(program) || ws.some((w) => /^-?\w*x\w*$/.test(w)) ? 'unpack' : 'pack', weight: W.edit - 16 };
    case 'sed': {
      const inPlace = ws.some((w) => /^-\w*i/.test(w) || w === '--in-place');
      const args = operands(ws, valued('-e -f')).filter(Boolean);
      const files = ws.includes('-e') ? args : args.slice(1);
      return inPlace ? onFiles('edit', files, W.edit) : files.length ? onFiles('read', files, W.read) : NONE;
    }
    case 'awk': case 'gawk': { const files = operands(ws, valued('-F -v -f')).slice(1); return files.length ? onFiles('read', files, W.read - 1) : NONE; }
    case 'jq': case 'yq': { const files = operands(ws, valued('--arg --argjson -f')).slice(ws.includes('-f') ? 0 : 1); return files.length ? onFiles('read', files.filter((f) => looksLikePath(f)), W.read + 1) : NONE; }
    case 'ls': case 'tree': case 'eza': case 'stat': case 'file': case 'du': {
      const key = program === 'du' ? 'size' : program === 'stat' || program === 'file' ? 'inspect' : 'list';
      const place = operands(ws, valued('-f -c -I -L')).find((w) => folderName(w));
      return { ...named(key, place && (/\.\w{1,5}$/.test(place) && !opaque(place) ? fileName(place) : folderName(place)), W.list) };
    }
    case 'find': case 'fd': case 'mdfind': case 'locate': {
      const name = flagValue(ws, '-name', '-iname', '-path') ?? (program === 'find' ? undefined : ops[0]);
      if (name && !/[$`]/.test(name)) return { key: 'find', what: short(name), weight: W.search - 8 };
      return named('list', program === 'find' && ws[1] ? folderName(ws[1]) : undefined, W.search - 10);
    }
    case 'diff': case 'cmp': case 'comm': case 'shasum': case 'md5': case 'md5sum': case 'sha256sum': return onFiles('compare', ops, W.read + 2);
    case 'wc': return ops.length ? onFiles('count', ops, W.list + 1) : NONE;
    case 'curl': case 'wget': case 'http': case 'xh': return request(ws);
    case 'sqlite3': case 'psql': case 'mysql': case 'duckdb': return database(ws, stage);
    case 'launchctl': case 'systemctl': case 'service': return /start|stop|restart|kick|boot|load|enable|disable/.test(ws[1] ?? '') ? { key: 'service', weight: W.process } : { key: 'serviceRead', weight: W.read };
    case 'docker': case 'docker-compose': case 'podman': case 'kubectl': return ws[1] === 'logs' ? { key: 'logs', weight: W.read + 4 } : { key: 'docker', weight: W.run };
    case 'ffmpeg': case 'ffprobe': case 'magick': case 'convert': case 'identify': case 'sips': case 'cwebp': case 'rsvg-convert': case 'montage': return media(ws);
    case 'pdftotext': case 'pdftoppm': case 'pdfinfo': case 'textutil': case 'pandoc': { const file = operands(ws, valued('-r -f -l -o -scale-to'))[0]; return named('document', file && fileName(file), W.request); }
    case 'open': return named('open', ops[0] && fileName(ops[0]), W.run);
    case 'xargs': { const inner = operands(ws, valued('-n -I -P -L -s -d'))[0]; return inner ? runs(ws.slice(ws.indexOf(inner)), stage, depth) : NONE; }
    default: return null;
  }
}

/** One program with its words, as an act. */
function runs(input: string[], stage: ShellStage, depth: number): Weighed {
  let ws = input;
  // `VAR=x`, `sudo`, `timeout 60`, `nice -n 10`, `do`, `then`: the program is what follows.
  while (ws.length) {
    const first = ws[0]!;
    if (/^[A-Za-z_]\w*\+?=/.test(first)) { ws = ws.slice(1); continue; }
    if (!PREFIXES.has(first)) break;
    ws = ws.slice(1);
    if (PREFIXES_WITH_VALUES.has(first)) while (ws[0] && (isFlag(ws[0]) || /^\d+(\.\d+)?[smh]?$/.test(ws[0]))) ws = ws.slice(1);
  }
  if (!ws.length) return NONE;
  const program = fileName(ws[0]!).replace(/^(python|node|ruby)3?\.\d+$/, '$1');
  // `tool --flag -- command`: a wrapper runs the command, and only what it runs says what for.
  const dashes = ws.indexOf('--');
  if (dashes > 0 && dashes < ws.length - 1 && !OWN_DASHES.has(program) && depth < MAX_DEPTH) {
    const inner = ws.slice(dashes + 1);
    return strongest(inner.length === 1 ? readActs(inner[0]!, depth + 1) : [runs(inner, stage, depth + 1)]);
  }
  if (SILENT.has(program)) return NONE;
  if (ws.length <= 4 && ws.some((w) => w === '--help' || w === '-h' && ws.length === 2)) return { key: 'help', what: short(program), weight: W.read + 6 };
  ws = [program, ...ws.slice(1)];
  if (SEARCHERS.has(program)) return search(ws, 1);
  if (TEST_RUNNERS.has(program)) return tests(ws);
  if (PRINTERS.has(program)) {
    if (program === 'cat' && stage.writesTo) return named('write', fileName(stage.writesTo), W.edit);
    const files = operands(ws, valued('-n -c -l -s'));
    if (!files.length) return NONE;
    if (program === 'tail' && ws.some((w) => /^-\w*[fF]$/.test(w))) return { key: 'logs', weight: W.read + 4 };
    return onFiles('read', files, W.read);
  }
  if (COMPILED.has(program)) {
    const sub = operands(ws)[0] ?? '';
    if (/^(test|nextest|t)$/.test(sub)) return tests(ws.slice(1));
    if (/^(build|b|install)$/.test(sub)) return { key: 'build', weight: W.test + 1 };
    if (/^(check|clippy|vet)$/.test(sub)) return { key: 'types', weight: W.test };
    if (sub === 'fmt') return { key: 'lint', weight: W.test };
    if (program === 'swift') return interpreter('swift', ws, stage);
    return { key: 'run', what: short(`${program} ${sub}`), weight: W.run };
  }
  if (INTERPRETERS.has(program)) return interpreter(program, ws, stage);
  const known = FAMILY.get(program) ?? plain(program, ws, stage, depth);
  if (known) return known;
  if (opaque(program)) return { key: 'runSome', weight: W.search };
  if (/\.\w{1,5}$/.test(program)) return scriptByFile(program, ws.slice(1));
  if (!/^[\w.+:@-]+$/.test(program)) return NONE;
  const sub = ws[1] && /^[a-z][\w:-]{1,24}$/.test(ws[1]) ? ` ${ws[1]}` : '';
  return { key: 'run', what: short(`${program}${sub}`), weight: W.run - 4 };
}

/** Every act of a script, with the variables it set read into the words that use them. */
function readActs(script: string, depth: number): Weighed[] {
  const variables = new Map<string, string>();
  const expand = (w: string): string => w.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name: string) => variables.get(name) ?? all);
  // `D="sqlite3 -readonly x.db"; $D "select …"`: a word that is only a variable is as many words as it holds.
  const wordsOf = (w: string): string[] => {
    if (!w.includes('$')) return [w];
    const value = expand(w);
    return /^\$(\w+|\{\w+\}|\(echo \$\w+\))$/.test(w) && value.includes(' ') ? value.replace(/^\$\(echo (.*)\)$/, '$1').split(/\s+/) : [value];
  };
  const stages = splitShell(script);
  const functions = new Set(stages.filter((s) => s.words[0]?.startsWith(FUNCTION_MARK)).map((s) => s.words[0]!.slice(1)));
  const acts: Weighed[] = [];
  let looping = false;
  stages.forEach((stage, i) => {
    if (stage.words[0]?.startsWith(FUNCTION_MARK) || functions.has(stage.words[0] ?? '')) return;
    const ws = stage.words.flatMap(wordsOf);
    if (/^(while|until|for)$/.test(ws[0] ?? '')) looping = true;
    for (const w of ws) {
      const assign = /^([A-Za-z_]\w*)=([^$`]+)$/.exec(w);
      if (!assign) break;
      variables.set(assign[1]!, assign[2]!);
    }
    const act = runs(ws, stage, depth);
    const before = acts[acts.length - 1];
    if (i > 0 && stages[i - 1]!.piped && before) {
      // `cat f | grep x`, `sed -n 1,9p f | rg x`: one search, in that file.
      if (act.key === 'search' && before.key === 'read') { acts[acts.length - 1] = { key: 'searchIn', what: act.what, where: before.what, weight: W.search }; return; }
      // Anything lighter at the end of a pipe only trims what the first program said.
      if (act.weight <= W.query && act.key !== 'dbRead') return;
    }
    if (act.weight > W.nothing) { acts.push(act); return; }
    if (stage.writesTo && !opaque(stage.writesTo) && /^(printf|echo)?$/.test(ws[0] ?? '')) acts.push(named('write', fileName(stage.writesTo), stage.heredoc !== undefined ? W.edit : W.list));
  });
  // A loop that sleeps is a wait, whatever it polls with.
  if (looping && acts.some((a) => a.key === 'wait')) {
    const polled = strongest(acts.filter((a) => a.key !== 'wait'));
    if (polled.weight < W.edit - 14) return [{ key: 'waitFor', weight: W.request + 1 }];
  }
  return acts;
}

/** Looking at a PR and at its checks is one thing to say, not two. */
const GITHUB_READS = /^(pr(Checks|View|List|Diff)|ciRuns|ciLog|githubRead)/;
/** The verb without the shape of its object: `readMore` and `read` are the same thing said twice. */
const verb = (act: Act): string => (GITHUB_READS.test(act.key) ? 'github' : act.key.replace(/(Some|More|In|Named)$/, ''));
/** Below this a second act is housekeeping (a listing, a status), not worth a word. */
const WORTH_SAYING = W.search;

const SAME_FILE: Record<string, string> = { 'write+run': 'writeRun', 'test+edit': 'editTest', 'test+write': 'editTest' };

/**
 * Which of the two is said first: what the reader gets out of it. The weight
 * says which acts count, but a script's file name or a table's is the agent's
 * own word: «Reads the state of PR 5196 and runs poll.sh», not the other way
 * round. And what was saved comes before the fact that it was published.
 */
const PLUMBING = /^(copy|move|remove|mkdir|unpack|pack|kill|gitAdd|gitFetch|install|wait)/;
const clarity = (act: Act): number => (/^run(Some)?$/.test(act.key) ? 0 : act.key.startsWith('db') ? 1 : 2);
function saidFirst(best: Weighed, other: Weighed): boolean {
  if (best.key.startsWith('push') && other.key === 'commit') return true;
  return other.weight >= W.remoteRead && !PLUMBING.test(other.key) && clarity(other) > clarity(best);
}

/** The command as one act, and the second one when it does two; `null` when nothing in it can be read. */
export function readShell(command: string): ShellReading | null {
  const acts = readActs(command, 0);
  const best = strongest(acts);
  if (best.weight === W.nothing) return null;
  // Staging is part of saving.
  const other = strongest(acts.filter((a) => verb(a) !== verb(best) && !(a.key === 'gitAdd' && best.key.startsWith('commit'))));
  const { weight, ...said } = best;
  if (other.weight < WORTH_SAYING || weight < WORTH_SAYING) return said;
  const { weight: _w, host: _h, ...then } = other;
  // Two things done to the same file read as one sentence, or as the one that counts.
  if (then.what && then.what === said.what) {
    const both = SAME_FILE[`${said.key}+${then.key}`];
    return both ? { ...said, key: both } : said;
  }
  // A look inside the file it has just changed adds nothing.
  if (then.where && then.where === said.what) return said;
  if (!saidFirst(best, other)) return { ...said, then };
  const { host, ...second } = said;
  return { ...then, then: second, ...(host ? { host } : {}) };
}

