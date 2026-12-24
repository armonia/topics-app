/**
 * What the small pictures of the app are drawn with. Their colours are fixed:
 * the picture of a theme must not follow the theme the page is in. Their sizes
 * are the app's own scale with another unit: inside a picture one step of
 * `--spacing` is a tenth of its font size, so the whole drawing grows with it.
 */
import type { CSSProperties } from 'react';

export type PreviewTheme = 'light' | 'dark';

export interface PreviewPalette {
  chrome: string; page: string; project: string; tab: string; current: string; text: string; soft: string; line: string; bubble: string;
}

export const PREVIEW_PALETTE: Record<PreviewTheme, PreviewPalette> = {
  light: { chrome: '#ebecee', page: '#ffffff', project: '#d0d1d4', tab: '#f3f4f5', current: '#ffffff', text: '#1f2023', soft: '#5a5c61', line: '#d9dadd', bubble: '#e4e5e8' },
  dark: { chrome: '#0b0c0e', page: '#1c1d1f', project: '#2d2f33', tab: '#1b1d20', current: '#36383d', text: '#eceef1', soft: '#a3a8b1', line: '#3a3c41', bubble: '#33353a' },
};

export const PREVIEW_PRIMARY = '#0066ff';
export const PREVIEW_BUSY = '#f59e0b';

/** The size of a picture seen from close: ten pixels, so a step is one pixel as in the app at 1:1. */
export const PREVIEW_CLOSE = '10px';

export const PREVIEW_SCALE = { '--spacing': '0.1em' } as CSSProperties;

/** Pixels of the app, in the unit of the picture. */
export const inPicture = (px: number): string => `${px / 10}em`;
