/**
 * What a folder wears in front of its name. The stored text (16 characters, one
 * column for every client) says which: `glyph:<name>` one of the drawings below,
 * `project:<8 characters of its id>` the real icon of a project, nothing the
 * plain folder. Any other text was typed before there was a choice: shown as is.
 */
export const FOLDER_GLYPHS = [
  'briefcase', 'box', 'school', 'shop', 'wallet', 'chart',
  'user', 'home', 'heart', 'star', 'chat', 'globe',
  'flask', 'zap', 'rocket', 'code', 'wrench', 'archive',
  'palette', 'camera', 'music', 'gamepad', 'book', 'plane',
] as const;
export type FolderGlyphName = (typeof FOLDER_GLYPHS)[number];

const GLYPH = 'glyph:';
const PROJECT = 'project:';
const ID_CHARS = 8;

export const glyphIcon = (name: FolderGlyphName): string => GLYPH + name;
export const projectIcon = (projectId: string): string => PROJECT + projectId.slice(0, ID_CHARS);

export type FolderIcon =
  | { kind: 'folder' }
  | { kind: 'glyph'; name: FolderGlyphName }
  | { kind: 'project'; path: string }
  | { kind: 'text'; text: string };

/** `paths`: project id -> its directory. A project that is gone, or a glyph this client does not know, is the plain folder. */
export function readFolderIcon(icon: string | null, paths: Readonly<Record<string, string>>): FolderIcon {
  if (!icon) return { kind: 'folder' };
  if (icon.startsWith(GLYPH)) {
    const name = FOLDER_GLYPHS.find((g) => glyphIcon(g) === icon);
    return name ? { kind: 'glyph', name } : { kind: 'folder' };
  }
  if (icon.startsWith(PROJECT)) {
    const id = Object.keys(paths).find((known) => projectIcon(known) === icon);
    return id ? { kind: 'project', path: paths[id]! } : { kind: 'folder' };
  }
  return { kind: 'text', text: icon };
}
