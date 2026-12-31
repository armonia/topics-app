/** For the unit tests: an installation where nobody chose anything. */
import { DEFAULT_NOTICE_CHOICE, NOTICE_TYPES } from '../../../../../shared/notice-routing';
import { DEFAULT_MEDIA_CLEANUP, DEFAULT_READABLE_VIEW_ON } from '../../../../../shared/setting-defaults';
import { DEFAULT_SETTINGS } from '../../../lib/settings';
import { DEFAULT_THEME_MODE } from '../../../hooks/useTheme';
import { DEFAULT_COLUMN } from '../../../hooks/useSidebarState';
import { DEFAULT_PANE_MEMORY_EVICTION } from '../../../state/nativePaneMemory';
import type { AppBehaviorSettings } from '../../../lib/api';
import type { SettingsValues } from './model';

/** The server fields the registry reads, all `null`: what a server nobody wrote to answers. */
const SERVER_FIELDS = [
  'timeZone', 'dockCount', 'finishedSeenAfterHours', 'finishedSessionPhrases', 'agentDeletableFolders', 'worktreeRoot',
  'sessionDefaultProvider', 'sessionDefaultModel', 'sessionDefaultEffort', 'sessionDefaultFast', 'taskSubagentModel', 'agentRuntime',
  'turnCheckpointsEnabled', 'keepAwakeEnabled', 'commandMaxMinutes', 'quotaDefaultLimit', 'quotaDefaultUnit', 'subagentCapUnit', 'subagentChildCap',
  'subagentChainCap', 'subagentParentCap', 'worktreeDiskFloorGb', 'worktreeMaxPerProject', 'worktreeAbandonDays', 'worktreeQuarantineDays',
  'gcForeign', 'cargoTargetMode', 'calendarEnabled', 'calendarRefreshMinutes', 'calendarHorizonDays', 'browserStoreCacheReapEnabled',
  'browserStoreReapEnabled', 'browserStoreReapAfterDays',
] as const;
const untouched = () => Object.fromEntries(SERVER_FIELDS.map((field) => [field, null])) as unknown as AppBehaviorSettings;

export function startValues(): SettingsValues {
  return {
    local: { ...DEFAULT_SETTINGS },
    theme: DEFAULT_THEME_MODE,
    column: { ...DEFAULT_COLUMN },
    device: { paneMemory: DEFAULT_PANE_MEMORY_EVICTION },
    app: untouched(),
    notices: {
      types: Object.fromEntries(NOTICE_TYPES.map((type) => [type, structuredClone({ type, ...DEFAULT_NOTICE_CHOICE })])),
      ownSound: null,
    },
    cleanup: { ...DEFAULT_MEDIA_CLEANUP, dedupe: true, junkFolders: true },
    readable: { fallbackEnabled: DEFAULT_READABLE_VIEW_ON, model: '' },
    catalog: { 'claude-code': { label: 'claude-code', models: [{ value: 'claude-opus-5-5', label: 'claude-opus-5-5' }] } },
  };
}
