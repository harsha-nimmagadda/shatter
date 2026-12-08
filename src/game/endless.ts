import { readStore, removeStore, writeStore } from '../ui/storage';
import { RUN_LIVES } from './run';

export type EndlessMode = 'endless' | 'daily';

/** Where an Endless run stands at the START of the current wave. */
export interface EndlessRun {
  mode: EndlessMode;
  /** Layout seed: random for Endless, a hash of the UTC date for Daily. */
  seed: number;
  /** 1-based wave about to be played. */
  wave: number;
  lives: number;
  score: number;
  /** UTC date (YYYY-MM-DD) the daily seed came from; null for Endless. */
  day: string | null;
}

export const ENDLESS_START_SPEED = 420;
export const ENDLESS_SPEED_STEP = 25;
export const ENDLESS_MAX_START_SPEED = 760;
export const MAX_WAVE = 999;
const MAX_LIVES = 99;

/** Ball speed at the start of a wave (and after a lost life in it). */
export function waveStartSpeed(wave: number): number {
  const w = Math.max(1, Math.floor(Number.isFinite(wave) ? wave : 1));
  return Math.min(ENDLESS_MAX_START_SPEED, ENDLESS_START_SPEED + ENDLESS_SPEED_STEP * (w - 1));
}

/** UTC calendar date as YYYY-MM-DD. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** FNV-1a hash of a string, as an unsigned 32-bit integer (never 0). */
export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h = (h ^ (h >>> 15)) >>> 0;
  return h === 0 ? 1 : h;
}

/** The Daily Challenge seed for a UTC date string: the same for everyone that day. */
export function dailySeed(day: string): number {
  return hashString(day);
}

/** A fresh run from wave 1 with 3 lives. Endless takes the given random seed; Daily ignores it and uses the date. */
export function startEndless(mode: EndlessMode, randomSeed: number, day: string): EndlessRun {
  return mode === 'daily'
    ? { mode, seed: dailySeed(day), wave: 1, lives: RUN_LIVES, score: 0, day }
    : { mode, seed: (randomSeed >>> 0) || 1, wave: 1, lives: RUN_LIVES, score: 0, day: null };
}

/** Wave cleared with `lives` and total `score` left: the next wave carries both. */
export function nextWave(run: EndlessRun, lives: number, score: number): EndlessRun {
  return { ...run, wave: Math.min(MAX_WAVE, run.wave + 1), lives: Math.max(1, Math.floor(lives)), score: Math.max(0, Math.floor(score)) };
}

/** PLAY AGAIN after game over: Endless gets a new seed, Daily replays the same seed. */
export function playAgain(run: EndlessRun, randomSeed: number, day: string): EndlessRun {
  return run.mode === 'daily' ? startEndless('daily', 0, run.day ?? day) : startEndless('endless', randomSeed, day);
}

// ---- Records ----

export interface Best {
  /** Highest wave reached. */
  wave: number;
  /** Highest score. */
  score: number;
}

export interface EndlessRecords {
  best: Best;
  /** Best per UTC day (YYYY-MM-DD), the last 30 days only. */
  daily: Record<string, Best>;
}

export const RECORDS_KEY = 'shatter.endless.v1';
export const ENDLESS_RUN_KEY = 'shatter.endlessRun.v1';
export const DAILY_KEEP = 30;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const int = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.floor(v))) : null;

export const emptyRecords = (): EndlessRecords => ({ best: { wave: 0, score: 0 }, daily: {} });

const parseBest = (raw: unknown): Best => {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return { wave: int(r.wave, 0, MAX_WAVE) ?? 0, score: int(r.score, 0, Number.MAX_SAFE_INTEGER) ?? 0 };
};

/** Keeps only the newest `keep` days. */
export function pruneDaily(daily: Record<string, Best>, keep: number = DAILY_KEEP): Record<string, Best> {
  const days = Object.keys(daily).sort().slice(-keep);
  const out: Record<string, Best> = {};
  for (const d of days) out[d] = daily[d]!;
  return out;
}

export function parseRecords(json: string | null): EndlessRecords {
  if (!json) return emptyRecords();
  let o: unknown;
  try {
    o = JSON.parse(json);
  } catch {
    return emptyRecords();
  }
  if (typeof o !== 'object' || o === null) return emptyRecords();
  const r = o as Record<string, unknown>;
  const daily: Record<string, Best> = {};
  if (typeof r.daily === 'object' && r.daily !== null) {
    for (const [k, v] of Object.entries(r.daily as Record<string, unknown>)) if (DAY_RE.test(k)) daily[k] = parseBest(v);
  }
  return { best: parseBest(r.best), daily: pruneDaily(daily) };
}

/** Records after a result: each field only ever goes up. Daily results update that day, Endless the overall best. */
export function recordResult(rec: EndlessRecords, mode: EndlessMode, day: string | null, wave: number, score: number): EndlessRecords {
  const up = (b: Best | undefined): Best => ({ wave: Math.max(b?.wave ?? 0, wave), score: Math.max(b?.score ?? 0, Math.round(score)) });
  if (mode === 'daily' && day && DAY_RE.test(day)) return { best: rec.best, daily: pruneDaily({ ...rec.daily, [day]: up(rec.daily[day]) }) };
  return { best: up(rec.best), daily: rec.daily };
}

/** The record to beat for a run: the Endless best, or that day's best. */
export function bestFor(rec: EndlessRecords, mode: EndlessMode, day: string | null): Best {
  return mode === 'daily' && day ? (rec.daily[day] ?? { wave: 0, score: 0 }) : rec.best;
}

/** True when `now` beats a previous record that actually existed (the very first run is not a "new best"). */
export function isNewBest(prev: Best, now: Best): boolean {
  if (prev.wave <= 0 && prev.score <= 0) return false;
  return now.wave > prev.wave || now.score > prev.score;
}

/** "Wave 7 · 12,300", or null when nothing is recorded. */
export function bestText(b: Best): string | null {
  return b.wave > 0 || b.score > 0 ? `Wave ${b.wave} · ${Math.round(b.score).toLocaleString('en-US')}` : null;
}

// ---- Saved run ----

/** Pure: a stored run, or null for missing/corrupt data. Out-of-range values are clamped. */
export function parseEndlessRun(json: string | null): EndlessRun | null {
  if (!json) return null;
  let o: unknown;
  try {
    o = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof o !== 'object' || o === null) return null;
  const r = o as Record<string, unknown>;
  if (r.mode !== 'endless' && r.mode !== 'daily') return null;
  const seed = int(r.seed, 1, 0xffffffff);
  const wave = int(r.wave, 1, MAX_WAVE);
  const lives = int(r.lives, 1, MAX_LIVES);
  const score = int(r.score, 0, Number.MAX_SAFE_INTEGER);
  if (seed === null || wave === null || lives === null || score === null) return null;
  const day = typeof r.day === 'string' && DAY_RE.test(r.day) ? r.day : null;
  if (r.mode === 'daily' && !day) return null;
  return { mode: r.mode, seed, wave, lives, score, day: r.mode === 'daily' ? day : null };
}

/** A saved run worth offering: not a pristine wave 1, and a Daily run only on its own day. */
export function resumableRun(saved: EndlessRun | null, today: string): EndlessRun | null {
  if (!saved) return null;
  if (saved.mode === 'daily' && saved.day !== today) return null;
  if (saved.wave === 1 && saved.score === 0 && saved.lives === RUN_LIVES) return null;
  return saved;
}

export const loadRecords = (): EndlessRecords => parseRecords(readStore(RECORDS_KEY));
export const saveRecords = (r: EndlessRecords): void => writeStore(RECORDS_KEY, JSON.stringify(r));
export const loadEndlessRun = (): EndlessRun | null => parseEndlessRun(readStore(ENDLESS_RUN_KEY));
export const saveEndlessRun = (r: EndlessRun): void => writeStore(ENDLESS_RUN_KEY, JSON.stringify(r));
export const clearEndlessRun = (): void => removeStore(ENDLESS_RUN_KEY);
