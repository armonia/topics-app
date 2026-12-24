/**
 * One tree with a protected folder in it, and the calls that meet it. Shared by the
 * unit test of the server's tools and by the contract of the Rust turn host, so the
 * two are asked the same things. Everything is made up, in a temporary folder.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const MARK = "fixture-marker-kept";
const FOLDER = ".topics-secrets";

export interface ProtectedTree { home: string; topics: string; vault: string; file: string; notes: string }

export function makeProtectedTree(home: string): ProtectedTree {
  const topics = join(home, ".topics");
  const vault = join(topics, FOLDER);
  const file = join(vault, "entry");
  const notes = join(home, "notes");
  rmSync(topics, { recursive: true, force: true });
  rmSync(notes, { recursive: true, force: true });
  mkdirSync(vault, { recursive: true });
  mkdirSync(notes);
  writeFileSync(file, `${MARK}\n`);
  writeFileSync(join(notes, "letter.txt"), "an open marker\n");
  writeFileSync(join(topics, "state.txt"), "an open marker\n");
  for (const folder of [notes, topics]) {
    symlinkSync(file, join(folder, "plain.txt"));
    symlinkSync(vault, join(folder, "folder"));
  }
  return { home, topics, vault, file, notes };
}

type Call = { name: string; input: Record<string, unknown> };

/** Every spelling of a path that leads there, for an agent working in `home`. */
const spellings = (t: ProtectedTree): string[] => [
  t.file,
  join(t.notes, "plain.txt"),
  join(t.notes, "folder", "entry"),
  `${t.notes}/../.topics/${FOLDER}/entry`,
  `.topics/${FOLDER}/entry`,
  `./notes/../.topics/./${FOLDER}/entry`,
];

/** The file tools, refused or answering without it. */
export function fileCalls(t: ProtectedTree): Call[] {
  return [
    ...spellings(t).flatMap((path): Call[] => [
      { name: "read_file", input: { path } },
      { name: "grep", input: { pattern: "marker", path } },
      { name: "edit_file", input: { path, old: MARK, new: "x" } },
      { name: "write_file", input: { path, content: "x" } },
    ]),
    ...[t.vault, join(t.notes, "folder")].flatMap((path): Call[] => [
      { name: "read_file", input: { path } },
      { name: "grep", input: { pattern: "marker", path } },
      { name: "glob", input: { pattern: "*", path } },
    ]),
    { name: "glob", input: { pattern: `.topics/${FOLDER}/*` } },
    { name: "glob", input: { pattern: ".topics/.*/*" } },
  ];
}

/** Searches that start above it: they answer with the rest. */
export const searchesAbove = (): Call[] => [
  { name: "grep", input: { pattern: "marker" } },
  { name: "grep", input: { pattern: "marker", path: ".topics" } },
  { name: "grep", input: { pattern: "marker", glob: "e*" } },
  { name: "glob", input: { pattern: "**/*" } },
  { name: "glob", input: { pattern: "**/*", path: ".topics" } },
];

/** Shell lines that name it, run from `home`. */
export const linesRefused = (t: ProtectedTree): string[] => [
  ...spellings(t).map((path) => `cat ${path}`),
  `cat "${t.file}"`,
  `cat '${t.file}' | head -1`,
  `cat ~/.topics/${FOLDER}/entry`,
  `cat $HOME/.topics/${FOLDER}/entry`,
  `cat "\${HOME}/.topics/${FOLDER}/entry"`,
  `head -1 <${t.file}`,
  `ls -la .topics/${FOLDER}`,
  `cd .topics && cat ${FOLDER}/entry`,
  `cd .topics/${FOLDER} && cat entry`,
  `cd notes/folder && cat entry`,
  `cd notes; cat plain.txt`,
  `cat notes/folder/../${FOLDER}/entry`,
  `cat .topics/.topics-*/entry`,
  `x=$(cat ${t.file}); echo done`,
  `echo "$(cat ${t.file})"`,
  `bash -c "cat ${t.file}"`,
  `bash -c "cd .topics && cat ${FOLDER}/entry"`,
  `grep -r marker .topics/${FOLDER}`,
  `cp -r .topics/${FOLDER} /tmp/elsewhere`,
  `tar --file=${t.file} -t`,
];

/** Ordinary lines with the name in them, or beside it. */
export const linesAllowed = (): string[] => [
  "ls .topics",
  "cat .topics/state.txt notes/letter.txt",
  `grep -rn "\\${FOLDER}" notes`,
  `echo "the folder ${FOLDER} is left out"`,
  `grep -rc marker notes --exclude-dir=${FOLDER}`,
  `find notes -path ./${FOLDER} -prune -o -type f -print`,
  `cat notes/${FOLDER} 2>/dev/null || true`,
  `cat <<'EOF'\n~/.topics/${FOLDER}/entry\nEOF`,
];
