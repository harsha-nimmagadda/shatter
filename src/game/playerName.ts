import { readStore, writeStore } from '../ui/storage';

export const NAME_KEY = 'shatter.name';
export const DEFAULT_NAME = 'Player';
export const NAME_MAX = 20;

/** Pure: a display name safe to show and send (no control characters, trimmed, capped). */
export function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_NAME;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX).trim();
  return s || DEFAULT_NAME;
}

export const loadName = (): string => cleanName(readStore(NAME_KEY));
export const saveName = (name: string): void => writeStore(NAME_KEY, cleanName(name));
