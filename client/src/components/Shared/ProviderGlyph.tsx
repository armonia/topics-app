import { Bot } from 'lucide-react';
import { ClaudeIcon } from './ClaudeIcon';
import { CodexIcon } from './CodexIcon';

/** The mark of who ran the work, from an engine name (`claude`, `codex`) or a model maker (`anthropic`, `openai`). */
export function ProviderGlyph({ provider, size = 12, className = 'text-app-text-secondary' }: { provider: string; size?: number; className?: string }) {
  const cls = `flex-none ${className}`;
  if (provider === 'claude' || provider === 'anthropic') return <ClaudeIcon size={size} className={cls} />;
  if (provider === 'codex' || provider === 'openai') return <CodexIcon size={size} className={cls} />;
  return <Bot size={size} className={cls} aria-hidden="true" />;
}
