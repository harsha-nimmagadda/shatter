import { describe, it, expect } from 'vitest';
import { GRID_COLS, parseLevel, validateLevel } from '../src/engine';
import {
  PATTERN_FAMILIES,
  generateWave,
  waveFamily,
  waveParams,
} from '../src/engine/generator';

function countHits(rows: readonly string[]): number {
  let hits = 0;
  for (const row of rows) {
    for (const ch of row) {
      if (ch === '1' || ch === 'x' || ch === 'm') hits += 1;
      else if (ch === '2' || ch === 'h') hits += 2;
      else if (ch === '3') hits += 3;
    }
  }
  return hits;
}

function countChar(rows: readonly string[], target: string): number {
  let n = 0;
  for (const row of rows) {
    for (const ch of row) {
      if (ch === target) n++;
    }
  }
  return n;
}

function nonClipRuns(row: string): number[] {
  const runs: number[] = [];
  let len = 0;
  for (const ch of row) {
    if (ch === '#') {
      if (len > 0) runs.push(len);
      len = 0;
    } else {
      len++;
    }
  }
  if (len > 0) runs.push(len);
  return runs;
}

describe('waveParams', () => {
  it('scales rows 5->10 and shifts HP mix toward 2s and 3s', () => {
    const p1 = waveParams(1);
    const p4 = waveParams(4);
    const p8 = waveParams(8);
    const p15 = waveParams(15);
    const p30 = waveParams(30);
    const p40 = waveParams(40);

    expect(p1.rows).toBe(5);
    expect(p30.rows).toBe(10);
    expect(p40.rows).toBe(10);
    expect(p1.rows).toBeLessThanOrEqual(p8.rows);
    expect(p8.rows).toBeLessThanOrEqual(p15.rows);

    expect(p1.hpWeights.hp1).toBeGreaterThan(0.7);
    expect(p1.hpWeights.hp3).toBe(0);
    expect(p15.hpWeights.hp2 + p15.hpWeights.hp3).toBeGreaterThan(p1.hpWeights.hp2 + p1.hpWeights.hp3);
    expect(p30.hpWeights.hp3).toBeGreaterThan(p4.hpWeights.hp3);
  });

  it('follows the unlock schedule and caps specials', () => {
    expect(waveParams(1).unlocks).toEqual({
      bombs: false,
      sliders: false,
      clips: false,
      hidden: false,
      regen: false,
    });
    expect(waveParams(2).unlocks.bombs).toBe(true);
    expect(waveParams(2).unlocks.sliders).toBe(false);
    expect(waveParams(3).unlocks.sliders).toBe(true);
    expect(waveParams(3).unlocks.clips).toBe(false);
    expect(waveParams(4).unlocks.clips).toBe(true);
    expect(waveParams(5).unlocks.hidden).toBe(false);
    expect(waveParams(6).unlocks.hidden).toBe(true);
    expect(waveParams(7).unlocks.regen).toBe(false);
    expect(waveParams(8).unlocks.regen).toBe(true);

    for (let w = 1; w <= 40; w++) {
      const p = waveParams(w);
      expect(p.maxSpecials.bombs).toBeLessThanOrEqual(6);
      expect(p.maxSpecials.sliders).toBeLessThanOrEqual(3);
      expect(p.maxSpecials.clips).toBeLessThanOrEqual(8);
      expect(p.maxSpecials.hidden).toBeLessThanOrEqual(10);
      expect(p.maxSpecials.regen).toBeLessThanOrEqual(8);
      expect(p.maxHits).toBeLessThanOrEqual(110);
    }
  });
});

describe('generateWave', () => {
  it('is pure and deterministic for identical (seed, wave)', () => {
    for (const [seed, wave] of [
      [42, 1],
      [20261208, 7],
      [99991, 18],
      [0, 30],
    ] as const) {
      const a = generateWave(seed, wave);
      const b = generateWave(seed, wave);
      expect(a).toEqual(b);
      expect(a.name).toBe(`Wave ${wave}`);
    }

    expect(generateWave(1, 5).rows).not.toEqual(generateWave(2, 5).rows);
    expect(generateWave(1, 2).rows).not.toEqual(generateWave(2, 1).rows);
  });

  it('implements at least 8 families and shows variety across waves 1-30', () => {
    expect(PATTERN_FAMILIES.length).toBeGreaterThanOrEqual(8);

    for (const seed of [1, 42, 20261208]) {
      const seen = new Set<string>();
      for (let w = 1; w <= 30; w++) {
        seen.add(waveFamily(seed, w));
      }
      expect(seen.size).toBeGreaterThanOrEqual(6);
    }
  });

  it('satisfies validity, symmetry, hit bounds, unlocks, slider room, and clip-gap rules across 200 seeds x 40 waves', () => {
    let wave1HitSum = 0;

    for (let seed = 1; seed <= 200; seed++) {
      for (let wave = 1; wave <= 40; wave++) {
        const params = waveParams(wave);
        const level = generateWave(seed, wave);

        expect(level.name).toBe(`Wave ${wave}`);
        expect(level.rows).toHaveLength(params.rows);
        expect(validateLevel(level), `seed=${seed} wave=${wave}`).toEqual([]);
        expect(() => parseLevel(level, wave)).not.toThrow();

        // Symmetry + clip-gap + slider room
        for (const row of level.rows) {
          expect(row).toHaveLength(GRID_COLS);
          for (let c = 0; c < GRID_COLS / 2; c++) {
            expect(row[c]).toBe(row[GRID_COLS - 1 - c]);
          }
          if (row.includes('#')) {
            for (const runLen of nonClipRuns(row)) {
              expect(runLen).toBeGreaterThanOrEqual(2);
            }
          }
          if (row.includes('m')) {
            const empties = [...row].filter((ch) => ch === '.').length;
            expect(empties).toBeGreaterThanOrEqual(2);
          }
        }

        // Hit-count bounds
        const hits = countHits(level.rows);
        expect(hits).toBeGreaterThanOrEqual(params.minHits);
        expect(hits).toBeLessThanOrEqual(110);
        expect(hits).toBeLessThanOrEqual(params.maxHits);
        if (wave === 1) wave1HitSum += hits;

        // Unlock schedule & per-wave caps
        const bombs = countChar(level.rows, 'x');
        const sliders = countChar(level.rows, 'm');
        const clips = countChar(level.rows, '#');
        const hidden = countChar(level.rows, 'h');
        const regen = countChar(level.rows, 'r');

        if (wave < 2) expect(bombs).toBe(0);
        if (wave < 3) expect(sliders).toBe(0);
        if (wave < 4) expect(clips).toBe(0);
        if (wave < 6) expect(hidden).toBe(0);
        if (wave < 8) expect(regen).toBe(0);

        expect(bombs).toBeLessThanOrEqual(6);
        expect(sliders).toBeLessThanOrEqual(3);
        expect(clips).toBeLessThanOrEqual(8);
        expect(hidden).toBeLessThanOrEqual(10);
        expect(regen).toBeLessThanOrEqual(8);
      }
    }

    const avgWave1Hits = wave1HitSum / 200;
    expect(avgWave1Hits).toBeGreaterThanOrEqual(34);
    expect(avgWave1Hits).toBeLessThanOrEqual(46);
  }, 30_000);
});
