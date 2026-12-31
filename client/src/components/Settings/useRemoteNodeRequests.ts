/** Requests from other computers and the authorizations given: read, answer, revoke. */
import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useT } from '../../hooks/useT';
import {
  approveLocalDelegatedRequest,
  delegatedRequests,
  denyLocalDelegatedRequest,
  listLocalDelegatedRequests,
  revokeLocalDelegatedAuthorization,
  type DelegatedMachineRequest,
} from './delegatedMachineAccess';
import { apiFetch } from '../../lib/shell/net';

interface LocalProject { id: string; name: string; path: string; incognito?: boolean }
interface LocalPerson { id: string; name: string; owner: boolean }

export function useRemoteNodeRequests() {
  const t = useT();
  const [requests, setRequests] = useState<DelegatedMachineRequest[]>([]);
  const [projects, setProjects] = useState<LocalProject[]>([]);
  const [people, setPeople] = useState<LocalPerson[]>([]);
  const [available, setAvailable] = useState(false);
  const [choicesLoaded, setChoicesLoaded] = useState(false);
  const [selection, setSelection] = useState<Record<string, { projectId: string; personId: string }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadRequests = useCallback(async () => {
    try {
      const pendingResponse = await apiFetch(...listLocalDelegatedRequests());
      // Guests do not see an empty approval box: the route is owner-only and
      // 403 means this surface simply is not theirs.
      if (pendingResponse.status === 403) { setAvailable(false); return; }
      if (!pendingResponse.ok) throw new Error(String(pendingResponse.status));
      const pendingBody = await pendingResponse.json();
      setAvailable(true);
      setRequests(delegatedRequests(pendingBody));
      setError(null);
    } catch {
      setError(t('settings.machines.remote.loadFailed'));
    }
  }, [t]);

  const loadChoices = useCallback(async () => {
    if (choicesLoaded) return;
    try {
      const [projectsResponse, devicesResponse] = await Promise.all([
        apiFetch('/api/projects', { credentials: 'same-origin' }),
        apiFetch('/api/auth/devices', { credentials: 'same-origin' }),
      ]);
      const [projectsBody, devicesBody] = await Promise.all([
        projectsResponse.ok ? projectsResponse.json() : Promise.resolve({ projects: [] }),
        devicesResponse.ok ? devicesResponse.json() : Promise.resolve({ people: [] }),
      ]);
      setProjects(((projectsBody as { projects?: LocalProject[] }).projects ?? []).filter((project) => !project.incognito));
      setPeople(((devicesBody as { people?: LocalPerson[] }).people ?? []).filter((person) => person.owner));
      setChoicesLoaded(true);
    } catch {
      setError(t('settings.machines.remote.loadFailed'));
    }
  }, [choicesLoaded, t]);

  useEffect(() => { void loadRequests(); }, [loadRequests]);

  // The app owns one WebSocket per window and republishes these security
  // frames on its local event bus. Filtering by purpose keeps legacy pairing
  // cards and delegated-node changes separate while allowing an already-open,
  // initially empty Devices page to refresh immediately.
  useEffect(() => {
    const refresh = (event: Event) => {
      const purpose = (event as CustomEvent<{ purpose?: string }>).detail?.purpose;
      if (purpose === 'delegated-node') void loadRequests();
    };
    window.addEventListener('topics:auth-pair-requested', refresh);
    window.addEventListener('topics:auth-pair-resolved', refresh);
    return () => {
      window.removeEventListener('topics:auth-pair-requested', refresh);
      window.removeEventListener('topics:auth-pair-resolved', refresh);
    };
  }, [loadRequests]);

  const pending = useMemo(() => requests.filter((request) => request.state === 'pending'), [requests]);
  const active = useMemo(() => requests.filter((request) => request.purpose === 'authorization'
    && (request.state === 'approved' || request.state === 'active')), [requests]);

  useEffect(() => {
    if (pending.length > 0) void loadChoices();
  }, [loadChoices, pending.length]);

  const ownerOptions = useMemo(() => people.map((person) => ({ value: person.id, label: person.name })), [people]);
  const projectOptions = useMemo(() => projects.map((project) => ({
    value: project.id,
    label: project.name,
    hint: project.path.split('/').slice(-2).join('/'),
  })), [projects]);

  const decide = async (request: DelegatedMachineRequest, approved: boolean) => {
    const chosen = selection[request.id];
    if (approved && (!chosen?.projectId || !chosen.personId)) return;
    setBusy(request.id);
    setError(null);
    try {
      const response = await apiFetch(...(approved
        ? approveLocalDelegatedRequest(request.id, chosen.projectId, chosen.personId)
        : denyLocalDelegatedRequest(request.id)));
      if (!response.ok) throw new Error(String(response.status));
      await loadRequests();
    } catch {
      setError(t('settings.machines.remote.decisionFailed'));
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (request: DelegatedMachineRequest) => {
    setBusy(request.id);
    setError(null);
    try {
      const response = await apiFetch(...revokeLocalDelegatedAuthorization(request.id));
      if (!response.ok) throw new Error(String(response.status));
      await loadRequests();
    } catch {
      setError(t('settings.machines.remote.revokeFailed'));
    } finally {
      setBusy(null);
    }
  };

  return { available, requests, pending, active, selection, setSelection, ownerOptions, projectOptions, busy, error, decide, revoke };
}
