// PR overlap guard: on every PR event (open, push, ready, close) recompute the
// overlaps between ALL open non-draft PRs by area (component/screen folder,
// OpenSpec capability, else the file) and requirement id, then fix labels,
// sticky comments and the `statusContext` commit status everywhere they drifted.
// Reads cost one paginated GraphQL query plus one batched query for spec texts,
// whatever the number of open PRs (plus one REST read per PR with a rename). Exit 1 when the triggering PR adds an id
// another open PR also adds; the other PR gets a failure status in the same run.
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, OVERLAP_CONFIG (default
// .github/pr-overlap.json). DRY_RUN=1 prints, writes nothing.
import { readFileSync } from "node:fs";
import {
  COMMENT_MARKER,
  addedReqIds,
  findAllOverlaps,
  isSpecPath,
  parseConfig,
  plan,
  prAreas,
  renderComment,
  type Action,
  type OverlapConfig,
  type PrFile,
  type PrInfo,
  type PrState,
} from "./pr-overlap-lib";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Deps = { repo: string; token: string; me: number; dry: boolean; cfg: OverlapConfig; fetch: Fetch; log: (s: string) => void };

type RawPr = {
  number: number;
  title: string;
  isDraft: boolean;
  headRefOid: string;
  baseRefOid: string;
  labels: { nodes: { name: string }[] };
  files: { nodes: (PrFile & { changeType?: string })[]; pageInfo: { hasNextPage: boolean } };
  comments: { nodes: { databaseId: number; body: string }[] };
  commits: { nodes: { commit: { status: { context: { state: string } | null } | null } }[] };
};

const PR_PAGE = `query($owner:String!,$name:String!,$after:String,$ctx:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:25,after:$after){pageInfo{hasNextPage endCursor}nodes{number title isDraft headRefOid baseRefOid labels(first:30){nodes{name}}files(first:100){nodes{path changeType}pageInfo{hasNextPage}}comments(last:40){nodes{databaseId body}}commits(last:1){nodes{commit{status{context(name:$ctx){state}}}}}}}}}`;

export async function run(d: Deps): Promise<{ exitCode: number; actions: Action[]; calls: number }> {
  let calls = 0;
  const [owner, name] = d.repo.split("/");
  const api = async (path: string, init: RequestInit = {}): Promise<any> => {
    calls++;
    const res = await d.fetch(`https://api.github.com${path}`, {
      ...init,
      headers: { authorization: `Bearer ${d.token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    });
    if (!res.ok && res.status !== 404 && res.status !== 422) throw new Error(`${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 || res.status === 404 ? null : res.json();
  };
  const queryGithub = async (query: string, variables: Record<string, unknown>) => {
    const j = await api("/graphql", { method: "POST", body: JSON.stringify({ query, variables }) });
    if (j?.errors?.length) throw new Error(`graphql: ${JSON.stringify(j.errors)}`);
    return j.data;
  };

  const raw: RawPr[] = [];
  for (let after: string | null = null; ; ) {
    const data = await queryGithub(PR_PAGE, { owner, name, after, ctx: d.cfg.statusContext });
    const page = data.repository.pullRequests;
    raw.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  // GraphQL has no old path for a rename: only PRs that rename something pay one REST read.
  for (const p of raw) {
    if (p.isDraft || !p.files.nodes.some((f) => f.changeType === "RENAMED")) continue;
    const rest: { filename: string; previous_filename?: string }[] = (await api(`/repos/${d.repo}/pulls/${p.number}/files?per_page=100`)) ?? [];
    const prev = new Map(rest.map((f) => [f.filename, f.previous_filename ?? null]));
    for (const f of p.files.nodes) f.previousPath = prev.get(f.path) ?? null;
  }
  for (const p of raw) if (p.files.pageInfo.hasNextPage) d.log(`#${p.number}: oltre 100 file, confronto sui primi 100`);

  // Whole spec texts at head and base, all PRs in one aliased query.
  const wanted: { pr: number; path: string; head: string; base: string }[] = [];
  for (const p of raw) {
    if (p.isDraft) continue;
    for (const f of p.files.nodes) if (isSpecPath(f.path)) wanted.push({ pr: p.number, path: f.path, head: p.headRefOid, base: p.baseRefOid });
  }
  const texts = new Map<string, string | null>();
  if (wanted.length) {
    const blob = (alias: string, expr: string) => `${alias}:object(expression:${JSON.stringify(expr)}){...on Blob{text}}`;
    const q = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${wanted
      .map((w, i) => `${blob(`h${i}`, `${w.head}:${w.path}`)} ${blob(`b${i}`, `${w.base}:${w.path}`)}`)
      .join(" ")}}}`;
    const repo = (await queryGithub(q, { owner, name })).repository;
    wanted.forEach((w, i) => {
      texts.set(`h${i}`, repo[`h${i}`]?.text ?? null);
      texts.set(`b${i}`, repo[`b${i}`]?.text ?? null);
    });
  }

  const infos: PrInfo[] = raw.map((p) => ({
    number: p.number,
    title: p.title,
    isDraft: p.isDraft,
    areas: prAreas(p.files.nodes, d.cfg),
    reqIds: addedReqIds(
      wanted.flatMap((w, i) => (w.pr === p.number ? [{ path: w.path, head: texts.get(`h${i}`) ?? null, base: texts.get(`b${i}`) ?? null }] : [])),
    ),
  }));
  const overlaps = findAllOverlaps(infos);
  const states: PrState[] = raw.map((p) => {
    const sticky = p.comments.nodes.find((c) => c.body.startsWith(COMMENT_MARKER));
    return {
      number: p.number,
      headOid: p.headRefOid,
      labels: p.labels.nodes.map((l) => l.name),
      sticky: sticky ? { id: sticky.databaseId, body: sticky.body } : null,
      status: p.commits.nodes[0]?.commit.status?.context?.state ?? null,
    };
  });
  const actions = plan(states, overlaps, d.me, d.cfg);
  // Closed or merged PR: no longer in the open list, its own label goes too.
  const meOpen = raw.some((p) => p.number === d.me);
  d.log(renderComment(overlaps.get(d.me) ?? [], d.cfg));
  for (const a of actions) d.log(`azione: ${JSON.stringify({ ...a, body: undefined })}`);

  if (!d.dry) {
    const R = `/repos/${d.repo}`;
    if (!meOpen) await api(`${R}/issues/${d.me}/labels/${encodeURIComponent(d.cfg.label)}`, { method: "DELETE" });
    for (const a of actions) {
      if (a.kind === "addLabel") await api(`${R}/issues/${a.pr}/labels`, { method: "POST", body: JSON.stringify({ labels: [d.cfg.label] }) });
      else if (a.kind === "removeLabel") await api(`${R}/issues/${a.pr}/labels/${encodeURIComponent(d.cfg.label)}`, { method: "DELETE" });
      else if (a.kind === "postComment") await api(`${R}/issues/${a.pr}/comments`, { method: "POST", body: JSON.stringify({ body: a.body }) });
      else if (a.kind === "editComment") await api(`${R}/issues/comments/${a.id}`, { method: "PATCH", body: JSON.stringify({ body: a.body }) });
      else if (a.kind === "setStatus")
        await api(`${R}/statuses/${a.sha}`, {
          method: "POST",
          body: JSON.stringify({ state: a.state, context: d.cfg.statusContext, description: a.description.slice(0, 140) }),
        });
    }
  }

  const clash = (overlaps.get(d.me) ?? []).filter((o) => o.reqIds.length);
  if (clash.length) d.log(`id di requisito già aggiunti da altre PR aperte: ${clash.map((o) => `#${o.number} ${o.reqIds.join(",")}`).join("; ")}`);
  return { exitCode: clash.length ? 1 : 0, actions, calls };
}

if (import.meta.main) {
  const { exitCode } = await run({
    repo: process.env.GITHUB_REPOSITORY!,
    token: process.env.GITHUB_TOKEN!,
    me: Number(process.env.PR_NUMBER),
    dry: process.env.DRY_RUN === "1",
    cfg: parseConfig(readFileSync(process.env.OVERLAP_CONFIG ?? ".github/pr-overlap.json", "utf8")),
    fetch,
    log: (s) => console.log(s),
  });
  process.exit(exitCode);
}
