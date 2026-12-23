/**
 * The client of `/api/project-links`, and the pure part of its panel: which
 * rows are proposals, what each row will do, and the answer a «yes» sends.
 */
import type { ProjectLinkRef, ProjectLinksAnswer, ProjectLinksOutcome, ProjectLinksView, ProjectLinkSubject } from '../../../shared/project-links';
import { apiFetch } from './shell/net';

export type { ProjectLinkRef, ProjectLinksView, ProjectLinkSubject } from '../../../shared/project-links';

async function call<T>(init?: RequestInit): Promise<T> {
  const response = await apiFetch('/api/project-links', {
    ...init,
    headers: { 'X-Topics-Action-Origin': 'interface', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
  });
  const body = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `HTTP ${response.status}`);
  return body;
}

export const projectLinksApi = {
  read: () => call<ProjectLinksView>(),
  answer: (answer: ProjectLinksAnswer) => call<ProjectLinksOutcome>({ method: 'POST', body: JSON.stringify(answer) }),
};

/** What the person changed on a row; a row they did not touch keeps its proposal, ticked. */
export type Picks = Record<string, { projectId: string; on: boolean }>;

export const subjectKey = (subject: Pick<ProjectLinkSubject, 'kind' | 'id'>) => `${subject.kind}:${subject.id}`;

export function pickOf(subject: ProjectLinkSubject, picks: Picks): { projectId: string; on: boolean } {
  return picks[subjectKey(subject)] ?? { projectId: subject.suggestion?.projectId ?? '', on: !!subject.suggestion };
}

/** The rows in reading order: the proposals by project, then the rest by name. */
export function splitSubjects({ projects, subjects }: ProjectLinksView, query: string): { proposed: ProjectLinkSubject[]; rest: ProjectLinkSubject[] } {
  const q = query.trim().toLocaleLowerCase();
  const nameOf = new Map(projects.map((project) => [project.id, project.name]));
  const shown = subjects.filter((subject) => subject.name.toLocaleLowerCase().includes(q));
  const byName = (a: ProjectLinkSubject, b: ProjectLinkSubject) => a.name.localeCompare(b.name);
  const project = (subject: ProjectLinkSubject) => nameOf.get(subject.suggestion?.projectId ?? '') ?? '';
  return {
    proposed: shown.filter((subject) => subject.suggestion).sort((a, b) => project(a).localeCompare(project(b)) || byName(a, b)),
    rest: shown.filter((subject) => !subject.suggestion).sort(byName),
  };
}

/** The links a «yes» writes: the ticked rows on screen that name a project. */
export function linksToConfirm(subjects: ProjectLinkSubject[], picks: Picks): ProjectLinkRef[] {
  return subjects.flatMap((subject) => {
    const pick = pickOf(subject, picks);
    return pick.on && pick.projectId ? [{ kind: subject.kind, id: subject.id, projectId: pick.projectId }] : [];
  });
}
