/** A tool's own name, without the server it comes from (`mcp__topics__set_goal` is `set_goal`). Apart from `tool-phrase.ts`, which the client loads after its first bundle. */
export function bareToolName(name: string): string {
  const parts = name.trim().replace(/^tool[.:]/i, '').split('__').filter(Boolean);
  return parts[parts.length - 1] ?? name;
}
