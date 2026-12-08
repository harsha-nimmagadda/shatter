import { describe, expect, it } from 'vitest';
import {
  bestFor, bestText, dailySeed, emptyRecords, isNewBest, nextWave, parseEndlessRun, parseRecords, playAgain, recordResult,
  resumableRun, startEndless, utcDay, waveStartSpeed,
} from '../src/game/endless';
import { ATTRACT_ENDLESS_MAX_WAVE, Attract } from '../src/game/attract';
import { RESET_KEYS } from '../src/game/reset';
import { CONFIG, createWorld, generateWave } from '../src/engine';
import { buildEndlessCases, endlessCsvHeader, endlessCsvRow, runEndless, summarizeEndless } from '../src/sim';

describe('endless wave state', () => {
  it('start speed ramps 25 per wave from 420 and caps at 760', () => {
    expect(waveStartSpeed(1)).toBe(420);
    expect(waveStartSpeed(2)).toBe(445);
    expect(waveStartSpeed(14)).toBe(745);
    expect(waveStartSpeed(15)).toBe(760);
    expect(waveStartSpeed(500)).toBe(760);
    expect(waveStartSpeed(0)).toBe(420);
    expect(waveStartSpeed(NaN)).toBe(420);
  });
  it('a fresh run is wave 1 with 3 lives; the next wave carries lives and score', () => {
    const r = startEndless('endless', 1234, '2026-12-08');
    expect(r).toMatchObject({ mode: 'endless', seed: 1234, wave: 1, lives: 3, score: 0, day: null });
    expect(nextWave(r, 2, 4500)).toMatchObject({ wave: 2, lives: 2, score: 4500, seed: 1234 });
  });
  it('daily seed is a stable hash of the UTC date', () => {
    expect(dailySeed('2026-12-08')).toBe(dailySeed('2026-12-08'));
    expect(dailySeed('2026-12-08')).not.toBe(dailySeed('2026-12-09'));
    expect(dailySeed('2026-12-08')).toBeGreaterThan(0);
    expect(Number.isInteger(dailySeed('2026-12-08'))).toBe(true);
    expect(startEndless('daily', 99, '2026-12-08')).toMatchObject({ seed: dailySeed('2026-12-08'), day: '2026-12-08' });
  });
  it('utcDay uses UTC, not local time', () => {
    expect(utcDay(new Date('2026-12-08T23:59:59Z'))).toBe('2026-12-08');
    expect(utcDay(new Date('2026-12-09T00:00:00Z'))).toBe('2026-12-09');
  });
  it('play again: new seed for Endless, same seed for Daily', () => {
    const e = startEndless('endless', 5, '2026-12-08');
    expect(playAgain(e, 777, '2026-12-08').seed).toBe(777);
    const d = startEndless('daily', 5, '2026-12-08');
    expect(playAgain(d, 777, '2026-12-09')).toEqual(d);
    expect(playAgain(d, 777, '2026-12-09').wave).toBe(1);
  });
});

describe('endless records', () => {
  it('keeps the best wave and best score separately for Endless', () => {
    let r = emptyRecords();
    r = recordResult(r, 'endless', null, 5, 9000);
    r = recordResult(r, 'endless', null, 7, 4000);
    expect(r.best).toEqual({ wave: 7, score: 9000 });
    r = recordResult(r, 'endless', null, 3, 100);
    expect(r.best).toEqual({ wave: 7, score: 9000 });
  });
  it('tracks Daily per day without touching the Endless best', () => {
    let r = recordResult(emptyRecords(), 'daily', '2026-12-08', 4, 3000);
    r = recordResult(r, 'daily', '2026-12-08', 6, 2000);
    expect(r.daily['2026-12-08']).toEqual({ wave: 6, score: 3000 });
    expect(r.best).toEqual({ wave: 0, score: 0 });
    expect(bestFor(r, 'daily', '2026-12-08').wave).toBe(6);
    expect(bestFor(r, 'daily', '2026-12-09')).toEqual({ wave: 0, score: 0 });
    expect(bestFor(r, 'endless', null)).toEqual({ wave: 0, score: 0 });
  });
  it('keeps only the last 30 days', () => {
    let q = emptyRecords();
    for (let d = 1; d <= 31; d++) q = recordResult(q, 'daily', `2026-12-${String(d).padStart(2, '0')}`, d, d);
    const days = Object.keys(q.daily).sort();
    expect(days).toHaveLength(30);
    expect(days[0]).toBe('2026-12-02');
    expect(days[29]).toBe('2026-12-31');
  });
  it('round-trips and survives garbage', () => {
    const r = recordResult(recordResult(emptyRecords(), 'endless', null, 8, 5000), 'daily', '2026-12-08', 3, 700);
    expect(parseRecords(JSON.stringify(r))).toEqual(r);
    expect(parseRecords(null)).toEqual(emptyRecords());
    expect(parseRecords('{x')).toEqual(emptyRecords());
    expect(parseRecords('[1]')).toEqual(emptyRecords());
    const bad = parseRecords(JSON.stringify({ best: { wave: -4, score: 'x' }, daily: { nope: { wave: 1, score: 1 }, '2026-01-01': { wave: 2.9, score: 5 } } }));
    expect(bad.best).toEqual({ wave: 0, score: 0 });
    expect(bad.daily).toEqual({ '2026-01-01': { wave: 2, score: 5 } });
  });
  it('new best needs a record that existed and a higher wave or score', () => {
    expect(isNewBest({ wave: 0, score: 0 }, { wave: 5, score: 900 })).toBe(false);
    expect(isNewBest({ wave: 4, score: 900 }, { wave: 5, score: 100 })).toBe(true);
    expect(isNewBest({ wave: 4, score: 900 }, { wave: 3, score: 1000 })).toBe(true);
    expect(isNewBest({ wave: 4, score: 900 }, { wave: 4, score: 900 })).toBe(false);
  });
  it('formats the best line', () => {
    expect(bestText({ wave: 0, score: 0 })).toBeNull();
    expect(bestText({ wave: 7, score: 12300 })).toBe('Wave 7 · 12,300');
  });
  it('reset clears the endless keys', () => {
    expect(RESET_KEYS).toContain('shatter.endless.v1');
    expect(RESET_KEYS).toContain('shatter.endlessRun.v1');
  });
});

describe('saved endless run', () => {
  const run = { mode: 'endless' as const, seed: 4242, wave: 6, lives: 2, score: 8100, day: null };
  it('round-trips and clamps', () => {
    expect(parseEndlessRun(JSON.stringify(run))).toEqual(run);
    expect(parseEndlessRun(JSON.stringify({ ...run, wave: 0, lives: 0, score: -3 }))).toMatchObject({ wave: 1, lives: 1, score: 0 });
    const d = { ...run, mode: 'daily' as const, day: '2026-12-08' };
    expect(parseEndlessRun(JSON.stringify(d))).toEqual(d);
  });
  it('rejects garbage', () => {
    expect(parseEndlessRun(null)).toBeNull();
    expect(parseEndlessRun('{x')).toBeNull();
    expect(parseEndlessRun(JSON.stringify({ ...run, mode: 'nope' }))).toBeNull();
    expect(parseEndlessRun(JSON.stringify({ ...run, seed: 'a' }))).toBeNull();
    expect(parseEndlessRun(JSON.stringify({ ...run, mode: 'daily', day: 'today' }))).toBeNull();
  });
  it('resumes only worthwhile runs; a daily run only on its own day', () => {
    expect(resumableRun(run, '2026-12-08')).toEqual(run);
    expect(resumableRun(null, '2026-12-08')).toBeNull();
    expect(resumableRun(startEndless('endless', 1, '2026-12-08'), '2026-12-08')).toBeNull();
    const d = { ...run, mode: 'daily' as const, day: '2026-12-08' };
    expect(resumableRun(d, '2026-12-08')).toEqual(d);
    expect(resumableRun(d, '2026-12-09')).toBeNull();
  });
});

describe('endless in the engine and attract', () => {
  it('a wave world starts and resets at its own start speed', () => {
    const w = createWorld(generateWave(11, 5), { seed: 1, startSpeed: waveStartSpeed(5) });
    expect(w.speed).toBe(520);
    expect(w.startSpeed).toBe(520);
    expect(createWorld(generateWave(11, 1), { seed: 1 }).startSpeed).toBe(CONFIG.startSpeed);
  });
  it('the title demo sometimes plays a generated wave, deterministically', () => {
    const waves: (number | null)[] = [];
    const a = new Attract(2024);
    for (let i = 0; i < 80; i++) {
      waves.push(a.endlessWave);
      a.restart();
    }
    const b = new Attract(2024);
    const again: (number | null)[] = [];
    for (let i = 0; i < 80; i++) {
      again.push(b.endlessWave);
      b.restart();
    }
    expect(again).toEqual(waves);
    const n = waves.filter((w) => w !== null).length;
    expect(n).toBeGreaterThan(5);
    expect(n).toBeLessThan(40);
    for (const w of waves) if (w !== null) expect(w).toBeLessThanOrEqual(ATTRACT_ENDLESS_MAX_WAVE);
  });
});

describe('endless sim', () => {
  it('is deterministic, carries lives and reports deaths per wave', () => {
    const a = runEndless({ bot: 'novice', seed: 3, maxWaves: 6 });
    expect(runEndless({ bot: 'novice', seed: 3, maxWaves: 6 })).toEqual(a);
    expect(a.deathsPerWave.split(';').length).toBe(a.outcome === 'gameover' ? a.wavesCleared + 1 : a.wavesCleared);
    expect(a.wavesCleared).toBeLessThanOrEqual(6);
  });
  it('stops at the wave cap and the time cap', () => {
    const w = runEndless({ bot: 'pro', seed: 1, maxWaves: 2 });
    expect(w.outcome === 'waveCap' || w.outcome === 'gameover').toBe(true);
    expect(w.wavesCleared).toBeLessThanOrEqual(2);
    const t = runEndless({ bot: 'pro', seed: 1, maxTimeSec: 5 });
    expect(t.outcome).toBe('timeCap');
    expect(t.timeSec).toBeLessThanOrEqual(5.1);
  });
  it('summarizes per bot and writes CSV', () => {
    const rs = [runEndless({ bot: 'novice', seed: 1, maxWaves: 3 }), runEndless({ bot: 'novice', seed: 2, maxWaves: 3 })];
    const [s] = summarizeEndless(rs);
    expect(s!.bot).toBe('novice');
    expect(s!.runs).toBe(2);
    expect(s!.waveP10).toBeLessThanOrEqual(s!.waveMedian);
    expect(s!.waveMedian).toBeLessThanOrEqual(s!.waveP90);
    expect(endlessCsvRow(rs[0]!).split(',')).toHaveLength(endlessCsvHeader().split(',').length);
    expect(buildEndlessCases(['pro']).map((c) => c.bot)).toEqual(['pro']);
    expect(() => buildEndlessCases(['bogus'])).toThrow();
  });
});
