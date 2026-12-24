/** What `/api/project-links` says and takes: the subjects with no project yet and the person's answers. */
import type { ProjectSuggestion } from './project-suggest';

export interface ProjectLinkRef { kind: 'job' | 'channel'; id: string; projectId: string }

export interface ProjectLinkSubject {
  kind: ProjectLinkRef['kind'];
  id: string;
  name: string;
  /** The chat service of a channel («discord»); null for a job. */
  service: string | null;
  enabled: boolean;
  /** Under a project this job would also run in the project's folder. */
  movesRun: boolean;
  suggestion: ProjectSuggestion | null;
}

export interface ProjectLinksView { projects: Array<{ id: string; name: string }>; subjects: ProjectLinkSubject[] }
/** `undo` takes back a link, `reconsider` a refusal: one never touches the other. */
export interface ProjectLinksAnswer { link?: ProjectLinkRef[]; refuse?: ProjectLinkRef[]; undo?: ProjectLinkRef[]; reconsider?: ProjectLinkRef[] }
export interface ProjectLinksOutcome { linked: ProjectLinkRef[]; skipped: ProjectLinkRef[] }
