import { useEffect, useState } from 'react';
import { cachedIconTint, sampleIconTint } from '../lib/iconTint';

/** The dominant colour of an icon, `null` while unknown or when it has none. */
export function useIconTint(src: string | null): string | null {
  // The answer is kept WITH its source and compared on read: an old colour never shows on a new icon.
  const [sampled, setSampled] = useState<{ src: string; tint: string | null } | null>(() => {
    const known = src ? cachedIconTint(src) : undefined;
    return src && known !== undefined ? { src, tint: known } : null;
  });
  useEffect(() => {
    if (!src) return;
    let alive = true;
    void sampleIconTint(src).then((tint) => { if (alive) setSampled({ src, tint }); });
    return () => { alive = false; };
  }, [src]);
  return src !== null && sampled?.src === src ? sampled.tint : null;
}
