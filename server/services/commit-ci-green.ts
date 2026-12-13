import { spawnCapped } from "./ci-evidence";

/** True when the latest CI workflow run of a commit has completed with success. */
export async function commitCiGreen(repo: string, commit: string): Promise<boolean> {
  if (!repo) return false;
  const argv = ["gh", "run", "list", "--commit", commit, "--workflow", "ci.yml", "--limit", "1", "--json", "status,conclusion", "-q", '.[0] | [.status, .conclusion] | join(":")'];
  const r = await spawnCapped(argv, repo);
  return r.code === 0 && r.out.trim() === "completed:success";
}
