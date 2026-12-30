/** The signs a folder can take: the plain folder, the real icons of the projects inside, the drawings. */
import { useT } from '../../hooks/useT';
import { useProjectIcon } from '../Shared/projectIconStore';
import { FOLDER_GLYPHS, glyphIcon, projectIcon } from '../../lib/folderIcon';
import type { FolderLogo } from '../../lib/folderDialog';
import { PressArea } from '../../ui/primitives/Bare';
import { FolderGlyph } from './FolderGlyph';

interface Choice { icon: string | null; label: string }
interface Picking { value: string | null; color: string | null; onChange: (icon: string | null) => void }

export function FolderIconChoices({ logos, ...picking }: Picking & { logos: readonly FolderLogo[] }) {
  const tr = useT();
  return (
    <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={tr('folders.icon')} data-testid="folder-dialog-icons">
      <Option icon={null} label={tr('folders.plainIcon')} {...picking} />
      {logos.map((logo) => <LogoOption key={logo.id} logo={logo} {...picking} />)}
      {FOLDER_GLYPHS.map((name) => <Option key={name} icon={glyphIcon(name)} label={tr(`folders.glyph.${name}`)} {...picking} />)}
    </div>
  );
}

/** A project that ships no icon has none to lend. */
function LogoOption({ logo, ...picking }: Picking & { logo: FolderLogo }) {
  const tr = useT();
  if (useProjectIcon(logo.path).status !== 'has') return null;
  return <Option icon={projectIcon(logo.id)} label={tr('folders.logoOf', { name: logo.name })} {...picking} />;
}

function Option({ icon, label, value, color, onChange }: Picking & Choice) {
  const picked = value === icon;
  return (
    <PressArea
      role="radio"
      aria-checked={picked}
      aria-label={label}
      title={label}
      onClick={() => onChange(icon)}
      className={`flex h-8 w-8 coarse:h-11 coarse:w-11 items-center justify-center rounded-md ${picked ? 'bg-app-hover ring-2 ring-primary' : 'hover:bg-app-hover'}`}
    >
      <FolderGlyph icon={icon} color={color} size={16} />
    </PressArea>
  );
}
