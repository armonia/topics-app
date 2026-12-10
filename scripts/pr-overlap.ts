// PR overlap guard: on every PR open/push, find the OTHER open PRs touching the
// same files, OpenSpec capability or requirement id, and say it on the PR now,
// not at merge time. Sticky comment + label `sovrapposizione`; exit 1 only when
// two open PRs add the same requirement id (that one cannot both land).
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER. DRY_RUN=1 prints, writes nothing.
import { COMMENT_MARKER, findOverlaps, renderComment, type PrFile, type PrInfo } from "./pr-overlap-lib";

const repo = process.env.GITHUB_REPOSITORY!;
const me = Number(process.env.PR_NUMBER);
const token = process.env.GITHUB_TOKEN!;
const dry = process.env.DRY_RUN === "1";
const LABEL = "sovrapposizione";

async function gh(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
  });
  if (!res.ok && res.status !== 404) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 || res.status === 404 ? null : res.json();
}

async function all(path: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await gh(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!batch?.length) break;
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

async function info(pr: { number: number; title: string }): Promise<PrInfo> {
  const files: PrFile[] = (await all(`/repos/${repo}/pulls/${pr.number}/files`)).map((f) => ({ filename: f.filename, patch: f.patch }));
  return { number: pr.number, title: pr.title, files };
}

const open = await all(`/repos/${repo}/pulls?state=open`);
const mine = open.find((p) => p.number === me) ?? (await gh(`/repos/${repo}/pulls/${me}`));
const [meInfo, ...others] = await Promise.all([info(mine), ...open.filter((p) => p.number !== me).map(info)]);
const overlaps = findOverlaps(meInfo, others);
const body = renderComment(overlaps);
console.log(body);

if (!dry) {
  const comments = await all(`/repos/${repo}/issues/${me}/comments`);
  const prev = comments.find((c) => typeof c.body === "string" && c.body.startsWith(COMMENT_MARKER));
  // No overlap and never had one: stay silent rather than add noise to every PR.
  if (prev) await gh(`/repos/${repo}/issues/comments/${prev.id}`, { method: "PATCH", body: JSON.stringify({ body }) });
  else if (overlaps.length) await gh(`/repos/${repo}/issues/${me}/comments`, { method: "POST", body: JSON.stringify({ body }) });
  if (overlaps.length) await gh(`/repos/${repo}/issues/${me}/labels`, { method: "POST", body: JSON.stringify({ labels: [LABEL] }) });
  else await gh(`/repos/${repo}/issues/${me}/labels/${LABEL}`, { method: "DELETE" });
  // The older PRs learn about the newcomer too, or only the second one would know.
  for (const o of overlaps) {
    await gh(`/repos/${repo}/issues/${o.number}/labels`, { method: "POST", body: JSON.stringify({ labels: [LABEL] }) });
  }
}

const clash = overlaps.filter((o) => o.reqIds.length);
if (clash.length) {
  console.error(`id di requisito già aggiunti da altre PR aperte: ${clash.map((o) => `#${o.number} ${o.reqIds.join(",")}`).join("; ")}`);
  process.exit(1);
}
