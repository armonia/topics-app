import type { SessionDefaults } from '../../../shared/session-defaults';
import { request } from './apiBase';

/** The default session profile a new chat starts from, as app settings. `null`
 *  = the provider's own default. Its sub-agent model is `taskSubagentModel`. */
export interface SessionDefaultSettings {
  sessionDefaultProvider: string | null;
  sessionDefaultModel: string | null;
  sessionDefaultEffort: string | null;
  sessionDefaultFast: boolean | null;
}

/** The default session profile as the server holds it: the global layer, the
 *  project's override (null without a project) and the two resolved. */
export interface SessionDefaultsView {
  app: SessionDefaults;
  project: SessionDefaults | null;
  defaults: SessionDefaults;
}

export const sessionDefaultsApi = {
  async get(projectId: string | null): Promise<SessionDefaultsView> {
    return request<SessionDefaultsView>(projectId ? `/projects/${encodeURIComponent(projectId)}/session-defaults` : '/session-defaults');
  },
  /** Writes the project's override; a null field falls back to the global one. */
  async updateProject(projectId: string, patch: Partial<SessionDefaults>): Promise<SessionDefaultsView> {
    return request<SessionDefaultsView>(`/projects/${encodeURIComponent(projectId)}/session-defaults`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
  },
};
