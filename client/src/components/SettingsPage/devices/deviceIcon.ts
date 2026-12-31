import { Monitor, Smartphone, Tablet } from 'lucide-react';

/** A guess from the name the server gave it («iPhone», «Mac»): the glyph only, nothing depends on it. */
export function deviceIcon(name: string) {
  if (/ipad|tablet/i.test(name)) return Tablet;
  if (/mac|windows|linux|\bpc\b|computer/i.test(name)) return Monitor;
  return Smartphone;
}
