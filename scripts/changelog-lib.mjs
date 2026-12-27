/**
 * changelog-lib — pure transforms that turn raw git log data into a structured,
 * per-version changelog. No I/O here (git calls live in gen-changelog.mjs) so the
 * logic is unit-testable with a fixture (scripts/changelog-lib.test.ts).
 *
 * Grouping model: the version a commit ships in is the version recorded in the
 * lockstep version files (tauri.conf.json/package.json) by the FIRST version-bump
 * that lands at-or-after it. auto-bump.yml commits `chore(release): bump vX` right
 * after work lands on main, so commits between bump v(X-1) and bump vX ship as X.
 * We take the *version file value* as the authority (via `boundaryMap`), so odd
 * bump wordings / manual bumps still group correctly. Trailing commits after the
 * last bump fold into `currentVersion` (the value in the files right now).
 */

/** Bucket a conventional-commit type into a user-facing changelog section. */
export function bucketForType(type) {
  switch (type) {
    case 'feat':
    case 'redesign':
      return 'new';
    case 'fix':
    case 'hotfix':
    case 'harden':
    case 'security':
      return 'fixes';
    case 'perf':
      return 'perf';
    default:
      // refactor, chore, test, docs, style, spike, ci, build, other → under the hood
      return 'internal';
  }
}

/** Strip a trailing "… + bump v2.1.118" / "; bump 2.1.121" / "· bump vX" tail. */
export function stripBumpTail(subject) {
  return subject
    .replace(/\s*[+·;,-]?\s*bump\s+v?(?:ersione\s+)?\d+\.\d+\.\d+.*$/i, '')
    .trim();
}

/** Strip a trailing "(052f53ef)" / "(54601eeb)" bare-hash parenthetical. */
function stripTrailingHash(text) {
  return text.replace(/\s*\((?:[0-9a-f]{7,40})\)\s*$/i, '').trim();
}

/**
 * Noise = commits that should never appear as a changelog entry: pure release
 * bumps, merges, lockfile churn, throwaway CI probes.
 */
export function isNoise(subject) {
  const s = subject.trim();
  if (/^merge\b/i.test(s)) return true;
  if (/^chore\(release\)\s*:/i.test(s) && /bump|version/i.test(s)) return true;
  if (/^chore\s*:\s*bump\s+v?(?:ersione)?/i.test(s)) return true;
  if (/Cargo\.lock/i.test(s)) return true;
  if (/ci probe|throwaway/i.test(s)) return true;
  // The visual bot's commit on main (visual-refresh.sh): pictures of the tests only.
  if (/^screen baselines refreshed on main/i.test(s)) return true;
  // A bump commit that carried NO other work, once its bump tail is stripped.
  if (/\bbump\s+v?(?:ersione\s+)?\d+\.\d+\.\d+/i.test(s) && !stripBumpTail(s)) return true;
  return false;
}

/**
 * Parse one commit subject into a changelog entry, or null if it's noise / has no
 * real content once the bump tail is removed.
 * @returns {{type,scope,bucket,text}|null}
 */
export function parseEntry(subject) {
  if (isNoise(subject)) return null;
  let s = stripBumpTail(subject);
  if (!s || isNoise(s)) return null;
  s = stripTrailingHash(s);

  const m = s.match(/^(\w+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/);
  if (!m) {
    // No conventional prefix — keep as a generic entry only if it's substantive.
    return { type: 'other', scope: null, bucket: 'internal', text: s };
  }
  const [, type, scope, breaking, rawText] = m;
  const lowerType = type.toLowerCase();
  // A lone "chore:" with an empty body is a stray boundary artifact — drop it.
  const text = stripTrailingHash(rawText.trim());
  if (!text) return null;
  return {
    type: lowerType,
    scope: scope || null,
    bucket: bucketForType(lowerType),
    text,
    breaking: Boolean(breaking),
  };
}

const EMPTY_SECTIONS = () => ({ new: [], fixes: [], perf: [], internal: [] });

/**
 * Build the structured changelog.
 * @param {Array<{hash:string,date:string,subject:string}>} commits oldest→newest
 * @param {Map<string,string>} boundaryMap  commit-hash → version it sets
 * @param {string} currentVersion  version in the files at HEAD (for trailing work)
 * @returns {Array<{version,date,sections}>} newest-first, only versions with entries
 */
export function buildChangelog(commits, boundaryMap, currentVersion) {
  // version-string → { version, date, sections, order }
  const byVersion = new Map();
  const ensure = (version, date) => {
    let v = byVersion.get(version);
    if (!v) {
      v = { version, date, sections: EMPTY_SECTIONS() };
      byVersion.set(version, v);
    }
    // Keep the latest date seen for the version (the bump date).
    if (date && (!v.date || date > v.date)) v.date = date;
    return v;
  };

  const seen = new Set(); // dedupe identical entry text within a version
  const addEntry = (version, date, subject) => {
    const e = parseEntry(subject);
    if (!e) return;
    const key = `${version}\u0000${e.bucket}\u0000${e.text.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    ensure(version, date).sections[e.bucket].push({
      it: e.text,
      en: '',
      scope: e.scope,
      breaking: e.breaking,
    });
  };

  let buffer = []; // commits awaiting the bump that ships them
  for (const c of commits) {
    const boundaryVersion = boundaryMap.get(c.hash);
    if (boundaryVersion) {
      // Everything buffered ships as this version.
      for (const b of buffer) addEntry(boundaryVersion, c.date, b.subject);
      buffer = [];
      // The bump commit itself may carry inline work ("fix(...) + bump vX").
      addEntry(boundaryVersion, c.date, c.subject);
      continue;
    }
    buffer.push(c);
  }
  // Trailing (post-last-bump) work → the current file version.
  for (const b of buffer) addEntry(currentVersion, b.date, b.subject);

  const hasEntries = (v) =>
    v.sections.new.length + v.sections.fixes.length + v.sections.perf.length + v.sections.internal.length > 0;

  // Newest-first by semver.
  const cmp = (a, b) => {
    const pa = a.version.split('.').map(Number);
    const pb = b.version.split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
    return 0;
  };
  return [...byVersion.values()].filter(hasEntries).sort(cmp);
}

const SECTION_TITLES_IT = { new: 'Novità', fixes: 'Correzioni', perf: 'Prestazioni', internal: 'Sotto il cofano' };
const SECTION_TITLES_EN = { new: 'New', fixes: 'Fixes', perf: 'Performance', internal: 'Under the hood' };

/** Render the canonical Italian CHANGELOG.md from the structured changelog. */
export function renderMarkdown(versions) {
  const out = ['# Changelog', '', '_Generato da `bun run changelog` a partire dalla cronologia git su `main`. Non modificare a mano._', ''];
  for (const v of versions) {
    out.push(`## ${v.version}${v.date ? ` — ${v.date}` : ''}`, '');
    for (const key of ['new', 'fixes', 'perf', 'internal']) {
      const items = v.sections[key];
      if (!items.length) continue;
      out.push(`### ${SECTION_TITLES_IT[key]}`);
      for (const it of items) {
        const scope = it.scope ? `**${it.scope}** · ` : '';
        out.push(`- ${scope}${it.it}`);
      }
      out.push('');
    }
  }
  return out.join('\n');
}

export { SECTION_TITLES_IT, SECTION_TITLES_EN };
