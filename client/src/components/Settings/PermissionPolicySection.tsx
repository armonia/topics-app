import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { appSettingsApi, projectsApi } from '../../lib/api';
import { PERMISSION_POLICY_CHOICES, policyBlurbKey, policyLabelKey } from '../../lib/permissionPolicy';
import type { PermissionPolicy, Project } from '../../../../shared/types';
import { SettingSelect } from './SettingSelect';

/**
 * Where a person picks how chats ask for permissions: the app-wide default
 * ("Approve for me" out of the box) and, per project, an override plus the
 * plain-words rules the reviewer reads. A topic can still override both from
 * its own settings.
 */
export function PermissionPolicySection() {
  const tr = useT();
  const [globalPolicy, setGlobalPolicy] = useState<PermissionPolicy | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [rules, setRules] = useState('');
  const [error, setError] = useState<string | null>(null);

  const project = projects.find((p) => p.id === projectId) ?? projects[0] ?? null;

  const load = useCallback(async () => {
    try {
      const [settings, list] = await Promise.all([appSettingsApi.get(), projectsApi.list()]);
      setGlobalPolicy((settings.defaultPermissionPolicy as PermissionPolicy | null | undefined) ?? null);
      setProjects(list.projects);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setRules(project?.permissionRules ?? ''); }, [project?.id, project?.permissionRules]);

  const options = PERMISSION_POLICY_CHOICES.map((p) => ({ value: p, label: tr(policyLabelKey(p)) }));

  async function saveGlobal(v: string | null) {
    const next = (v as PermissionPolicy | null) ?? null;
    setGlobalPolicy(next);
    try { await appSettingsApi.update({ defaultPermissionPolicy: next }); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); void load(); }
  }

  async function saveProject(patch: { permissionPolicy?: PermissionPolicy | null; permissionRules?: string | null }) {
    if (!project) return;
    try {
      const updated = await projectsApi.update(project.id, patch);
      setProjects((all) => all.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

  const effective = (project?.permissionPolicy ?? globalPolicy ?? 'review') as PermissionPolicy;

  return (
    <div className="space-y-3" data-testid="settings-permission-policy">
      <div>
        <h3 className="flex items-center gap-1.5 text-prose font-medium text-app-text mb-1">
          <ShieldCheck size={14} />
          {tr('permissionPolicy.section.title')}
        </h3>
        <p className="text-compact leading-snug text-app-text-muted">{tr('permissionPolicy.section.blurb')}</p>
      </div>
      {error && <div className="rounded px-2 py-1 text-compact text-red-500 bg-red-500/5">{error}</div>}
      <SettingSelect
        label={tr('permissionPolicy.global.label')}
        hint={tr(policyBlurbKey(globalPolicy ?? 'review'))}
        value={globalPolicy}
        options={options}
        autoLabel={`${tr(policyLabelKey('review'))}`}
        onChange={(v) => void saveGlobal(v)}
      />
      {project && (
        <div className="space-y-2" data-testid="settings-permission-project">
          {projects.length > 1 && (
            <SettingSelect
              label={tr('permissionPolicy.project.label')}
              value={project.id}
              options={projects.map((p) => ({ value: p.id, label: p.name || p.path }))}
              autoLabel={project.name || project.path}
              onChange={(v) => setProjectId(v ?? projects[0]?.id ?? null)}
            />
          )}
          <SettingSelect
            label={`${tr('permissionPolicy.project.label')}: ${project.name || project.path}`}
            hint={tr(policyBlurbKey(effective))}
            value={project.permissionPolicy ?? null}
            options={options}
            autoLabel={tr('permissionPolicy.follow')}
            onChange={(v) => void saveProject({ permissionPolicy: (v as PermissionPolicy | null) ?? null })}
          />
          <label className="block text-compact text-app-text" htmlFor="permission-rules">{tr('permissionPolicy.rules.label')}</label>
          <textarea
            id="permission-rules"
            data-testid="permission-rules"
            value={rules}
            onChange={(e) => setRules(e.target.value)}
            placeholder={tr('permissionPolicy.rules.placeholder')}
            rows={3}
            maxLength={2000}
            className="w-full rounded-md border border-app-border bg-app-hover/30 px-2 py-1.5 text-compact text-app-text"
          />
          <button
            type="button"
            data-testid="permission-rules-save"
            disabled={rules.trim() === (project.permissionRules ?? '')}
            onClick={() => void saveProject({ permissionRules: rules.trim() || null })}
            className="rounded-md px-3 py-1.5 text-compact font-medium bg-primary/10 text-app-text disabled:opacity-40"
          >
            {tr('permissionPolicy.rules.save')}
          </button>
        </div>
      )}
    </div>
  );
}
