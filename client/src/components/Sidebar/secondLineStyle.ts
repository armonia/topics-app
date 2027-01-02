import type { CSSProperties } from 'react';

/** The second line of a row spans it whole, less the boxes of 16px in front of the words (`--second`, in index.css). */
export const secondLineStyle = (boxes: number): CSSProperties => ({ '--second': `calc(100cqi - ${16 * boxes}px)` }) as CSSProperties;
