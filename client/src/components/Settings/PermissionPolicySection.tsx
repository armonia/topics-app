import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, ShieldCheck } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { appSettingsApi, projectsApi } from '../../lib/api';
import { commandGuardApi } from '../../lib/apiCommandGuard';
import { PERMISSION_POLICY_CHOICES, policyBlurbKey, policyLabelKey } from '../../lib/permissionPolicy';
import type { PermissionPolicy, Project } from '../../../../shared/types';
import { SettingSelect } from './SettingSelect';
import { Button } from '../../ui/primitives/Button';
import { TextArea } from '../../ui/primitives/Field';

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
  const [guardOn, setGuardOn] = useState(true);
  const [draft, setDraft] = useState<{ key: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Closed at rest: the form is tall, and on a phone it would push its controls
  // under the home indicator at the foot of the tools sheet.
  const [open, setOpen] = useState(false);

  const project = projects.find((p) => p.id === projectId) ?? projects[0] ?? null;
  // The draft belongs to one saved value of one project; any other value starts clean.
  const draftKey = `${project?.id ?? ''}:${project?.permissionRules ?? ''}`;
  const rules = draft?.key === draftKey ? draft.text : (project?.permissionRules ?? '');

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
  useEffect(() => {
    let alive = true;
    Promise.all([appSettingsApi.get(), projectsApi.list()]).then(([settings, list]) => {
      if (!alive) return;
      setGlobalPolicy((settings.defaultPermissionPolicy as PermissionPolicy | null | undefined) ?? null);
      setProjects(list.projects);
    }).catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    commandGuardApi.get().then((on) => { if (alive) setGuardOn(on); }).catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, []);

  async function saveGuard(on: boolean) {
    try { await commandGuardApi.set(on); setGuardOn(on); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }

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
      <Button
        variant="ghost"
        testId="settings-permission-policy-toggle"
        expanded={open}
        icon={ShieldCheck}
        trailing={open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        onClick={() => setOpen((v) => !v)}
        className="min-h-11 w-full justify-start"
      >
        {tr('permissionPolicy.section.title')}
      </Button>
      {open && <p className="text-compact leading-snug text-app-text-muted">{tr('permissionPolicy.section.blurb')}</p>}
      {open && error && <div className="rounded px-2 py-1 text-compact text-red-500 bg-red-500/5">{error}</div>}
      {open && (<>
      <SettingSelect
        label={tr('permissionPolicy.global.label')}
        hint={tr(policyBlurbKey(globalPolicy ?? 'review'))}
        value={globalPolicy}
        options={options}
        autoLabel={`${tr(policyLabelKey('review'))}`}
        onChange={(v) => void saveGlobal(v)}
      />
      <SettingSelect
        label={tr('permissionPolicy.guard.label')}
        hint={tr('permissionPolicy.guard.hint')}
        value={guardOn ? null : 'off'}
        options={[{ value: 'off', label: tr('permissionPolicy.guard.off') }]}
        autoLabel={tr('permissionPolicy.guard.on')}
        onChange={(v) => void saveGuard(v !== 'off')}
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
          <TextArea
            label={tr('permissionPolicy.rules.label')}
            value={rules}
            onChange={(text) => setDraft({ key: draftKey, text })}
            placeholder={tr('permissionPolicy.rules.placeholder')}
            rows={3}
          />
          <Button
            variant="secondary"
            testId="permission-rules-save"
            onClick={rules.trim() === (project.permissionRules ?? '') ? false : () => void saveProject({ permissionRules: rules.trim() || null })}
          >
            {tr('permissionPolicy.rules.save')}
          </Button>
        </div>
      )}
      </>)}
    </div>
  );
}
