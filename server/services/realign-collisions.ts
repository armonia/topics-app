import { reqIdCollisions } from "../../scripts/pr-overlap-lib";
import { LEGACY_MIGRATIONS_DIR, MIGRATIONS_DIR, findNumberCollisions } from "../../shared/migration-numbers";

type GitResult = { code: number | null; stdout: string };
type Git = (cwd: string, args: string[]) => Promise<GitResult>;

/**
 * Same rule as `bun run check:req-ids` (CI), run before the push: when the
 * branch diff touches `openspec/`, read every spec and active-change delta at
 * `ref` and report an id defined twice, naming it. `null` = no collision.
 * Costs a few `git show`, against a CI round trip lost on a taken id.
 */
export async function specIdCollision(git: Git, cwd: string, ref: string, defaultBranch: string): Promise<string | null> {
  const diff = await git(cwd, ["diff", "--name-only", `${defaultBranch}...${ref}`, "--", "openspec"]);
  if (diff.code !== 0 || diff.stdout.trim() === "") return null;
  const tree = await git(cwd, ["ls-tree", "-r", "--name-only", ref, "--", "openspec/specs", "openspec/changes"]);
  if (tree.code !== 0) return null;
  const files = tree.stdout.split("\n").map((l) => l.trim())
    .filter((f) => f.endsWith("/spec.md") && !f.startsWith("openspec/changes/archive/"));
  const docs = await Promise.all(files.map(async (path) => {
    const shown = await git(cwd, ["show", `${ref}:${path}`]);
    return { path, text: shown.code === 0 ? shown.stdout : "" };
  }));
  const errors = reqIdCollisions(
    docs.filter((d) => d.path.startsWith("openspec/specs/")),
    docs.filter((d) => d.path.startsWith("openspec/changes/")),
  );
  if (errors.length === 0) return null;
  return (
    `id di requisito già preso, rifiutato prima del push (stesso controllo di check:req-ids): ${errors.join("; ")}. ` +
    "Rinumera la tua definizione nel primo id libero guardando sia openspec/specs sia openspec/changes."
  );
}

/**
 * Shared by `tryMerge` (land) and the pre-review `realignOnMain`: a migration
 * number claimed by two different filenames between `defaultBranch` and
 * `branchName`. `null` = no collision. The rule lives in
 * `shared/migration-numbers.ts`; this only reads the two trees and phrases it.
 */
export async function migrationNumberCollision(git: Git, repoPath: string, branchName: string, defaultBranch: string): Promise<string | null> {
  const read = async (ref: string): Promise<string[]> => {
    const r = await git(repoPath, ["ls-tree", "-r", "--name-only", ref, "--", MIGRATIONS_DIR, LEGACY_MIGRATIONS_DIR]);
    return r.code === 0 ? r.stdout.split("\n").filter((l) => l.trim() !== "") : [];
  };
  const [base, mine] = await Promise.all([read(defaultBranch), read(branchName)]);
  const clash = findNumberCollisions(mine, base);
  if (clash.length === 0) return null;
  const detail = clash.map((c) => `${c.version}: ${c.files.join(" e ")}`).join(" · ");
  return (
    `collisione di numeri di migration (${detail}). Due file con lo stesso contatore vogliono dire che ` +
    "almeno uno dei due l'ha scelto credendolo libero: l'ordine che qualcuno si aspettava e' gia' saltato. " +
    "Rinumera la migration del RAMO col prefisso timestamp (`bun run migration:new <slug>`, mai le migration " +
    "gia' applicate su main) e rigenera il manifest."
  );
}
