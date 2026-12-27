/** The report strings of the parity test: the Bun cases, stress strings and a seeded generator. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dir, "../../../tests/fixtures");

export function fixtureReports(): string[] {
  const reopened = JSON.parse(readFileSync(join(FIXTURES, "delivery-reports-reopened.json"), "utf8")) as Record<string, { reports: string[] }>;
  const multi = JSON.parse(readFileSync(join(FIXTURES, "delivery-reports-multi-repo.json"), "utf8")) as Array<{ reports: string[] }>;
  return [...Object.values(reopened), ...multi].flatMap((card) => card.reports);
}

/** Every string literal of the Bun tests that is fed to the extractor or a check. */
export const BUN_CASES = [
  "Fatto (commit 0000000deadbee1).",
  "Toccati `tasks.ts` e `questo/file/non/esiste.ts`.",
  "Nuovo `simboloCheNessunoHaMaiScritto`.",
  "Vedi `goneSymbol`.",
  "Vedi `keptSymbol`.",
  "VERIFICA INDIPENDENTE OK — commit 60a4f445+cffc7a13, worktree pulito",
  "Verificato: il fix di fee32d7e (matchMedia) e' gia' nel worktree.",
  "Card chiusa, il fix di fee32d7e (matchMedia).",
  "Task completato: fix in a1b2c3d4, test verdi.",
  "In questo caso la correzione e' 9f8e7d6c.",
  "Ho fatto bun run check, poi il fix 7c6b5a49 ha chiuso il buco.",
  "il colore #deadbe1 del tema",
  "la parola defaced e decade non sono commit",
  "il numero 12345678 di riferimento",
  "versione 1.2.3 e porta 13334",
  "Ho lanciato `git` e `bun` e ho scritto `mioSimbolo`.",
  "✓ `check:deadcode` (6.4s), ✓ `check:migrations` (130ms), ✓ `test:unit`",
  "⚠️ Land NON riuscito: collisione di numeri di migration (202: 'main' ha 20260812…)",
  "`profile_share_token` in `app_settings` (migration `20260818052603`)",
  "migration 054",
  "migration rinumerata a `102-notification-log.sql`",
  "migration renumbered 054->055",
  "il peso e' in `a73f2f5d` (migration 089, NULL = light)",
  "il campo `decade` resta",
  "migration 098 (la migration 097 e' gia' presa): `done_actor`",
  "Nuovo worktree: `topics/tame-empire` (precedente: `50f30152-0605-494d-b7e6-cf6348063142`)",
  "Anteprima IDENTICA (md5 `7efc92f9`) a quella del task",
  "Portato in main con `ea5b230f`: nessun conflitto",
  "Commit e2fefb66a1b2c3d4e5f60718293a4b5c6d7e8f90 landato",
  "Fatto, commit id 0000000deadbee1.",
  "Commit ID: 0000000deadbee1",
  "migration a **102**",
  "migration 099",
  "Tre card (33d74061, 83439716, 65ed253f) restano aperte.",
  "run 5b137a57; cron 4295465f; card 1234abc; task 04d125e1b6; id=5952c74",
  "run commit 5b137a57; sha 4295465f; commit 04d125e1b6",
  "Fatto, commit ab12cd34ef56.",
  "Fatto il punto 1, resto nella card deadbeef.",
  "Fatto il punto 1, resto nella card 157b364b.",
  "Resto nella card 157b364b, bloccata su questa.",
  "Ora controlla i file .md/.txt/.js.",
  "Estensioni `.ts/.tsx` coperte.",
  "Coperti `.test.ts/.test.tsx` e .d.ts/.spec.js.",
  "Solo i file `.test.ts`.",
  "Scritto `.cache/.inventato.json`.",
  "Aggiornato MEMORY.md.",
  "Aggiornato `memory/MEMORY.md`.",
  "Aggiornato `~/.claude/projects/-some-project/memory/MEMORY.md`.",
  "Aggiornato CLAUDE.md.",
  "Toccato `.github/ci.yml` e `./app.ts`.",
  "Scritto `inventato.ts`.",
  "Vedi .md/.txt e `mai-scritto.md`.",
  "Scritto `docs/inventato.md`.",
  "Scritto CHANGELOG.md.",
  "Scritto `nessuna/cartella/CLAUDE.md`.",
  "Aggiornato `~/.claude/mai.md`.",
  "Appunto di lavoro: commit 60a4f445 non era quello giusto.",
  "Consegnato. Nessuna rivendicazione verificabile qui.",
  "commit 60a4f445",
  "commit cffc7a13",
  "commit 6dc39750",
  "commit 60a4f445 su `server/services/tasks.ts`",
  "Fatto, guarda la board.",
  "Aggiunto `slowSymbolNeverWritten` nel modulo.",
  "Fatto: migration 054 aggiunge `app_settings`.",
  "Vedi `server/services/deliveryReportChecks.ts:309`, `checkReport`.",
];

const HEX40 = "0123456789abcdef0123456789abcdef01234567";

export const STRESS = [
  "", " ", "è", "però il commit è 60a4f445è", "àcommit 60a4f445", "commità 60a4f445", "écommit abc1234d",
  "😀abc1234d😀", "md5😀😀😀😀😀😀 abc1234d", "md5 😀😀 abc1234d", "hash😀😀😀😀 abc1234d", "digest: 12345 abc1234d",
  `run${"è".repeat(37)} abc1234d`, `xxxxrun${" ".repeat(34)}abc1234d`, `caso   vero ${"\u00a0".repeat(30)}abc1234d`,
  "commit\u00a060a4f445", "commit\ufeff60a4f445", "commit\u008560a4f445", "commit\u200360a4f445+\u2028cffc7a13",
  "ſha 60a4f445", "\u212Aard 157b364b", "CARD «157b364b» e Task 'deadbeef' e card\n\"0000000a",
  "abc1234d-def5678a", "abc1234d def5678a", "abc1234d,def5678a", "-abc1234d", "abc1234d-", "_abc1234d", "abc1234d_",
  "0#abc1234d", "0xabc1234d", "0x abc1234d", "0X1234abcd", "#abc1234d", "a#abc1234d", "1 0-abc1234d",
  `${HEX40}`, `${HEX40}a`, `commit ${HEX40}abcdef`, `commit ${HEX40}+${HEX40}`, "commits 60a4f445 + cffc7a13 + 6dc39750g",
  "COMMIT 60A4F445", "sha: 60a4f445", "Sha `60A4F445`", "commit id=60a4f445", "commit  ID #  `60a4f445`",
  "/tmp/x/a.ts e ~/b/c.tsx e .github/w.yml e .env.json", "https://example.dev/a/b.ts e http://x.io//c.js",
  "file://~/x.md", "a:/b.ts", "a-/b.ts", "~/.x/y.md", "x~/.a.md", "../up.rs:3", "a/../b.sql:007", "n.ts:0",
  "big.ts:99999999999999999999999", `huge.ts:${"9".repeat(400)}`, "due volte a.ts:3 a.ts:03 a.ts a.ts:4",
  "x.ts.bak y.tsxx z.mjs. w.md, (k.html) [l.css] «m.yaml» n.yml: o.sh; p.json!", "è.ts città/menù.md",
  "a.TS B.Md .TEST.TS .Test.ts/.SPEC.js .md .d.ts/.x", "`ab` `abc` `_ab` `9abc` `abc`def`ghi` `HEAD` `Head` `null`",
  "`abcdef1` `ABCDEF12` `deadbeef` `1234567` `a1b2c3d4e5`",
  "migration 054->0555", "migration 0540->055", "migrations 054 → 055", "migrazioni numero 097-->098",
  "migrationx 054", "amigration 054", "migration rinumerata a to at 054", "migration to 054", "Migration\n\n**054**",
  "migration 054migration 055", "migration 0551 migration 056", "migrazione: 054", "migration`054`",
  "card 157b364b bloccata su questa", "card 157b364b.bloccata su questa", "card 157b364b\nbloccata su questa",
  "card 157b364b è BLOCCATO DA quest'ultima", "task 157b364b blocked by this one",
  `card 157b364b ${"😀".repeat(39)} bloccata su questa`, `card 157b364b ${"x".repeat(61)} bloccata su questa`,
  `card 157b364b ${"x".repeat(62)} bloccata su questa`, `card 00000000 ${"y".repeat(70)}card 157b364b bloccata su questa`,
  "card 00000000 e card 157b364b bloccata su questa", "card aaaaaaaa card 157b364b bloccata su questa. card 33d74061 blocked on this",
];

const FRAGMENTS = [
  "commit", "Commit", "sha", "commits", "id", "card", "Task", "run", "cron", "replay", "case", "caso", "turno", "vero",
  "md5", "sha256", "hash", "digest", "migration", "Migrazioni", "migrat", "renumbered", "rinumerata", "numero", "a",
  "to", "->", "→", "-->", "054", "055", "097", "098", "099", "102", "2026", "130ms", "`", "`", "`", "«", "»", "**",
  "(", ")", "[", "]", "{", "}", "<", ">", ".", ".", ",", ";", ":", "!", "?", "=", "#", "0x", "0", "+", "-", "-",
  "/", "/", "~/", "~", "./", "//", "https://", "è", "é", "ò", "😀", "\u00a0", "\u2003", "\ufeff", "\u0085",
  "\u2028", "\n", "\n", "\n\n", "\t", "\r", "ſ", "\u212A", "İ", "Σ", "'", "\"", "\\", "_",
  "bloccata su questa", "bloccato da quest'", "blocked on this", "60a4f445", "cffc7a13", "DEADBEE1",
  "0000000deadbee1", "a1b2c3d4", "fee32d7e", "157b364b", "33d74061", "1234567", "abcdefa", "abc1234", HEX40,
  "file.ts", "src/a.tsx", ".test.ts", ".md", "MEMORY.md", "a.ts", ":12", ":3", ":0", "x.json", "y.yaml", "z.yml",
  "w.c", "style.css", "dispatchIdleMin", "git", "done_actor", "app_settings", "null", "abc", "ts", "md", "js",
];

export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generated(count: number, seed: number): string[] {
  const next = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)]!;
  return Array.from({ length: count }, () => {
    let report = "";
    for (let i = Math.floor(next() * 40); i >= 0; i--) {
      report += pick(FRAGMENTS);
      if (next() < 0.4) report += " ";
    }
    return report;
  });
}
