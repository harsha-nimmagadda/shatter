import { GRID_COLS, type Level } from './level';
import { createRng, type Rng } from './rng';
import { validateLevel } from './validate';

const HALF_COLS = GRID_COLS / 2; // 5
const MAX_ATTEMPTS = 20;
const HARD_MAX_HITS = 110;

export type PatternFamily =
  | 'heart'
  | 'star'
  | 'invader'
  | 'mushroom'
  | 'crown'
  | 'smiley'
  | 'rocket'
  | 'diamond'
  | 'castle'
  | 'stripes'
  | 'chevrons'
  | 'arches'
  | 'checkerboard'
  | 'frame'
  | 'pyramid'
  | 'zigzag'
  | 'islands';

export interface WaveParams {
  wave: number;
  rows: number;
  targetHits: number;
  minHits: number;
  maxHits: number;
  hpWeights: {
    hp1: number;
    hp2: number;
    hp3: number;
  };
  unlocks: {
    bombs: boolean;
    sliders: boolean;
    clips: boolean;
    hidden: boolean;
    regen: boolean;
  };
  maxSpecials: {
    bombs: number;
    sliders: number;
    clips: number;
    hidden: number;
    regen: number;
  };
}

type TemplateCell = '.' | 'B' | 'A';
type GridCell = '.' | '1' | '2' | '3' | '#' | 'x' | 'm' | 'r' | 'h';

interface FamilyDef {
  name: PatternFamily;
  minRows: number;
  build: (rows: number, rng: Rng) => TemplateCell[][];
}

function clampWave(wave: number): number {
  return Math.max(1, Math.floor(Number.isFinite(wave) ? wave : 1));
}

/** Difficulty knobs for a wave (exported for tests and balancing). */
export function waveParams(wave: number): WaveParams {
  const w = clampWave(wave);
  const rows = Math.min(10, 5 + Math.floor(w / 2));
  // Endless waves are short and snappy (~40-60 s each); difficulty comes from speed and specials, not length.
  const targetHits = Math.min(66, Math.round(26 + 44 * ((w - 1) / (w + 9))));
  const minHits = Math.max(18, targetHits - 8);
  const maxHits = Math.min(HARD_MAX_HITS, targetHits + 10);

  const hp3 = w < 3 ? 0 : Number((0.05 + 0.35 * Math.min(1, (w - 3) / 25)).toFixed(3));
  const hp2 = Number((0.12 + 0.3 * Math.min(1, (w - 1) / 16)).toFixed(3));
  const hp1 = Number(Math.max(0.15, 1 - hp2 - hp3).toFixed(3));

  const unlocks = {
    bombs: w >= 2,
    sliders: w >= 3,
    clips: w >= 4,
    hidden: w >= 6,
    regen: w >= 8,
  };

  const maxSpecials = {
    bombs: unlocks.bombs ? Math.min(6, 2 + Math.floor((w - 2) / 4) * 2) : 0,
    sliders: unlocks.sliders ? 2 : 0,
    clips: unlocks.clips ? Math.min(8, 2 + Math.floor((w - 4) / 4) * 2) : 0,
    hidden: unlocks.hidden ? Math.min(10, 2 + Math.floor((w - 6) / 3) * 2) : 0,
    regen: unlocks.regen ? Math.min(8, 2 + Math.floor((w - 8) / 4) * 2) : 0,
  };

  return {
    wave: w,
    rows,
    targetHits,
    minHits,
    maxHits,
    hpWeights: { hp1, hp2, hp3 },
    unlocks,
    maxSpecials,
  };
}

function parseTemplate(lines: readonly string[]): TemplateCell[][] {
  return lines.map((line) => {
    const out: TemplateCell[] = [];
    for (let c = 0; c < HALF_COLS; c++) {
      const ch = line[c];
      out.push(ch === 'A' ? 'A' : ch === 'B' ? 'B' : '.');
    }
    return out;
  });
}

function emptyHalf(rows: number): TemplateCell[][] {
  return Array.from({ length: rows }, () => Array<TemplateCell>(HALF_COLS).fill('.'));
}

function padTemplate(core: readonly string[], rows: number, topPad: string, bottomPad: string): TemplateCell[][] {
  const out = [...core];
  while (out.length < rows) {
    if (out.length % 2 === 0) out.unshift(topPad);
    else out.push(bottomPad);
  }
  return parseTemplate(out.slice(0, rows));
}

const FAMILIES: readonly FamilyDef[] = [
  {
    name: 'heart',
    minRows: 5,
    build: (rows) => {
      if (rows === 5) {
        return parseTemplate(['.BB..', 'BBABB', '.BAAA', '..BBB', '...BB']);
      }
      if (rows === 6) {
        return parseTemplate(['.BB..', 'BBBB.', 'BBABB', '.BAAA', '..BBB', '...BB']);
      }
      if (rows === 7) {
        return parseTemplate(['.BB..', 'BBBB.', 'BBABB', 'BBAAA', '.BBBB', '..BBB', '...BB']);
      }
      const core = ['.BB..', 'BBBB.', 'BBABB', 'BBAAA', '.BBBA', '..BBB', '...BB', '....B'];
      return padTemplate(core, rows, 'A....', 'B....');
    },
  },
  {
    name: 'invader',
    minRows: 5,
    build: (rows) => {
      if (rows === 5) {
        return parseTemplate(['..B..', '.BBBB', 'BBABB', 'BBBBB', '.B.B.']);
      }
      if (rows === 6) {
        return parseTemplate(['..B..', '...B.', '..BBB', '.BBAB', 'BBBBB', 'B.B..']);
      }
      if (rows === 7) {
        return parseTemplate(['..B..', '...B.', '..BBB', '.BBAB', 'BBBBB', 'B.BBB', 'B.B..']);
      }
      const core = ['..B..', '...B.', '..BBB', '.BBAB', 'BBBBB', 'B.BBB', 'B.B..', '.B.B.'];
      return padTemplate(core, rows, 'A...A', 'BB..B');
    },
  },
  {
    name: 'crown',
    minRows: 5,
    build: (rows) => {
      if (rows === 5) {
        return parseTemplate(['B...B', 'BB.BB', 'BBABB', 'BBBBB', '.AAAA']);
      }
      if (rows === 6) {
        return parseTemplate(['B...B', 'BB.BB', 'BBABB', 'BBBBB', 'BAABA', '.BBBB']);
      }
      const core = ['B...A', 'B..BB', 'BB.BB', 'BBABB', 'BBBBB', 'BAABA', '.BBBB'];
      return padTemplate(core, rows, '....A', '..BBB');
    },
  },
  {
    name: 'diamond',
    minRows: 5,
    build: (rows) => {
      if (rows === 5) {
        return parseTemplate(['...BB', '.BBBB', 'BBABB', '.BBBB', '...BB']);
      }
      if (rows === 6) {
        return parseTemplate(['....B', '..BBB', '.BBAA', '.BBAA', '..BBB', '....B']);
      }
      if (rows === 7) {
        return parseTemplate(['....B', '...BB', '..BBA', '.BBAA', '..BBA', '...BB', '....B']);
      }
      if (rows === 8) {
        return parseTemplate(['....B', '...BB', '..BB.', '.BBAA', '.BBAA', '..BB.', '...BB', '....B']);
      }
      const core = ['....B', '...BB', '..BB.', '.BB.A', 'BB.AA', '.BB.A', '..BB.', '...BB', '....B'];
      return padTemplate(core, rows, 'B....', 'B....');
    },
  },
  {
    name: 'castle',
    minRows: 5,
    build: (rows) => {
      if (rows === 5) {
        return parseTemplate(['B.B.B', 'BBBBB', '.BBAB', '.BBBB', 'BB.BB']);
      }
      if (rows === 6) {
        return parseTemplate(['B.B.B', 'BBBBB', '.BBAB', '.BBBB', '.BB.B', 'BB.BB']);
      }
      const core = ['B.B.B', 'BBBBB', 'BB.BB', '.BBAB', '.BBBB', '.BB.B', 'BB.BB'];
      return padTemplate(core, rows, 'B...B', 'BB..B');
    },
  },
  {
    name: 'star',
    minRows: 6,
    build: (rows) => {
      if (rows === 6) {
        return parseTemplate(['....B', '...BB', 'BBBBB', '.BBAA', '..BBB', '.BB.B']);
      }
      const core = ['....B', '...BB', 'BBBBB', '.BBAA', '..BBB', '.BB..', 'B....'];
      return padTemplate(core, rows, '..A..', 'B...B');
    },
  },
  {
    name: 'mushroom',
    minRows: 6,
    build: (rows) => {
      if (rows === 6) {
        return parseTemplate(['..BBB', '.BAAB', 'BBABB', 'BBBBB', '...BB', '..BBB']);
      }
      const core = ['..BBB', '.BAAB', 'BBABB', 'BBBBB', 'BBBBB', '...BB', '..BBB'];
      return padTemplate(core, rows, '....B', '.BBBB');
    },
  },
  {
    name: 'smiley',
    minRows: 6,
    build: (rows) => {
      if (rows === 6) {
        return parseTemplate(['..BBB', '.BBBB', 'BBABB', 'BABBB', '.BAAA', '..BBB']);
      }
      const core = ['..BBB', '.BBBB', 'BBABB', 'BBBBB', 'BABBB', '.BAAA', '..BBB'];
      return padTemplate(core, rows, 'B...B', '...BB');
    },
  },
  {
    name: 'rocket',
    minRows: 7,
    build: (rows) => {
      if (rows === 7) {
        return parseTemplate(['....A', '...AB', '...BB', '..BAB', '..BBB', '.BBBB', 'B..BB']);
      }
      const core = ['....A', '...AB', '...BB', '..BAB', '..BBB', '.BBBB', 'BB.BB', 'B...B'];
      return padTemplate(core, rows, '..B..', '.B..A');
    },
  },
  {
    name: 'stripes',
    minRows: 5,
    build: (rows, rng) => {
      const style = rng.int(0, 2);
      const g = emptyHalf(rows);
      for (let r = 0; r < rows; r++) {
        if (rows >= 8 && r % 3 === 2) continue;
        for (let c = 0; c < HALF_COLS; c++) {
          if (style === 0) {
            if (r % 2 === 0) g[r]![c] = c === 2 ? 'A' : 'B';
            else g[r]![c] = c % 2 === 0 ? 'B' : '.';
          } else if (style === 1) {
            if (r % 3 === 0) g[r]![c] = c === 1 || c === 3 ? 'A' : 'B';
            else g[r]![c] = c !== 2 ? 'B' : '.';
          } else {
            if (r % 2 === 0) g[r]![c] = c > 0 ? 'B' : '.';
            else g[r]![c] = c < 4 ? (c === 1 ? 'A' : 'B') : '.';
          }
        }
      }
      return g;
    },
  },
  {
    name: 'chevrons',
    minRows: 5,
    build: (rows, rng) => {
      const flip = rng.int(0, 1) === 1;
      const g = emptyHalf(rows);
      for (let r = 0; r < rows; r++) {
        const rr = flip ? rows - 1 - r : r;
        const shift = rr % 3;
        for (let c = 0; c < HALF_COLS; c++) {
          const d = (c + shift) % 4;
          if (d < 3) g[r]![c] = d === 1 ? 'A' : 'B';
        }
      }
      return g;
    },
  },
  {
    name: 'arches',
    minRows: 5,
    build: (rows) => {
      const g = emptyHalf(rows);
      for (let r = 0; r < rows; r++) {
        if (r === 0) {
          g[r] = ['.', 'B', 'B', 'B', 'B'];
        } else if (r === 1) {
          g[r] = ['B', 'B', 'A', 'B', 'B'];
        } else if (r < rows - 2) {
          g[r] = ['B', '.', 'B', 'B', '.'];
        } else if (r === rows - 2) {
          g[r] = ['B', '.', 'B', '.', 'A'];
        } else {
          g[r] = ['B', '.', 'B', '.', '.'];
        }
      }
      return g;
    },
  },
  {
    name: 'checkerboard',
    minRows: 5,
    build: (rows, rng) => {
      const phase = rng.int(0, 1);
      const g = emptyHalf(rows);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < HALF_COLS; c++) {
          if (r === 0) {
            g[r]![c] = c === 4 ? 'A' : 'B';
          } else if ((r + c) % 2 === phase) {
            g[r]![c] = c >= 3 && r >= 2 && r <= rows - 2 ? 'A' : 'B';
          }
        }
      }
      return g;
    },
  },
  {
    name: 'frame',
    minRows: 5,
    build: (rows) => {
      const g = emptyHalf(rows);
      const midStart = Math.floor(rows / 2) - 1;
      const midEnd = midStart + (rows >= 8 ? 2 : 1);
      for (let r = 0; r < rows; r++) {
        if (r === 0) {
          g[r] = ['B', 'B', 'B', 'B', 'B'];
        } else if (r === rows - 1) {
          g[r] = ['B', 'B', '.', 'B', 'B'];
        } else if (r >= midStart && r <= midEnd) {
          g[r] = ['B', '.', 'B', 'A', 'A'];
        } else {
          g[r] = ['B', '.', '.', '.', '.'];
        }
      }
      return g;
    },
  },
  {
    name: 'pyramid',
    minRows: 5,
    build: (rows, rng) => {
      const inverted = rng.int(0, 1) === 1;
      const g = emptyHalf(rows);
      for (let r = 0; r < rows; r++) {
        const idx = inverted ? rows - 1 - r : r;
        const width = Math.min(HALF_COLS, Math.max(1, Math.round(((idx + 1) / rows) * HALF_COLS)));
        for (let c = HALF_COLS - width; c < HALF_COLS; c++) {
          g[r]![c] = c === HALF_COLS - 1 && r > 0 && r < rows - 1 ? 'A' : 'B';
        }
        if (width <= 2) g[r]![0] = 'B';
      }
      return g;
    },
  },
  {
    name: 'zigzag',
    minRows: 5,
    build: (rows, rng) => {
      const offset = rng.int(0, 2);
      const g = emptyHalf(rows);
      for (let r = 0; r < rows; r++) {
        const phase = (r + offset) % 4;
        const start = phase === 3 ? 1 : phase; // 0, 1, 2, 1
        for (let k = 0; k < 3; k++) {
          const c = start + k;
          if (c < HALF_COLS) g[r]![c] = k === 1 ? 'A' : 'B';
        }
      }
      return g;
    },
  },
  {
    name: 'islands',
    minRows: 5,
    build: (rows, rng) => {
      const g = emptyHalf(rows);
      const layout = rng.int(0, 1);
      for (let r = 0; r < rows; r++) {
        const band = Math.floor(r / 3);
        const inGap = r % 3 === 2 && rows >= 6;
        if (inGap) continue;
        if ((band + layout) % 2 === 0) {
          g[r] = ['B', 'B', '.', 'B', 'A'];
        } else {
          g[r] = ['.', 'B', 'A', 'B', '.'];
        }
      }
      return g;
    },
  },
];

export const PATTERN_FAMILIES: readonly PatternFamily[] = FAMILIES.map((f) => f.name);

function mixSeed(seed: number, wave: number, attempt = 0): number {
  let h = 2166136261;
  for (const v of [seed >>> 0, wave >>> 0, attempt >>> 0]) {
    h = Math.imul(h ^ (v + 0x9e3779b9), 16777619);
  }
  return (h ^ (h >>> 15)) >>> 0;
}

function pickFamily(seed: number, wave: number, rows: number, attempt: number): FamilyDef {
  const eligible = FAMILIES.filter((f) => f.minRows <= rows);
  const rng = createRng(mixSeed(seed, wave, attempt));
  let idx = rng.int(0, eligible.length - 1);
  if (wave > 1 && eligible.length > 1) {
    const prevParams = waveParams(wave - 1);
    const prevEligible = FAMILIES.filter((f) => f.minRows <= prevParams.rows);
    const prevRng = createRng(mixSeed(seed, wave - 1, 0));
    const prevName = prevEligible[prevRng.int(0, prevEligible.length - 1)]!.name;
    if (eligible[idx]!.name === prevName) {
      idx = (idx + 1 + rng.int(0, eligible.length - 2)) % eligible.length;
    }
  }
  return eligible[idx]!;
}

/** Deterministic pattern family selected for `(seed, wave)`. */
export function waveFamily(seed: number, wave: number): PatternFamily {
  const params = waveParams(wave);
  return pickFamily(seed, params.wave, params.rows, 0).name;
}

function mirrorHalfRow(left: readonly GridCell[]): string {
  let s = '';
  for (let c = 0; c < HALF_COLS; c++) s += left[c]!;
  for (let c = HALF_COLS - 1; c >= 0; c--) s += left[c]!;
  return s;
}

function toLevelRows(half: readonly (readonly GridCell[])[]): string[] {
  return half.map(mirrorHalfRow);
}

function hasValidClipGaps(row: string): boolean {
  if (!row.includes('#')) return true;
  let run = 0;
  for (let c = 0; c < row.length; c++) {
    if (row[c] === '#') {
      if (run > 0 && run < 2) return false;
      run = 0;
    } else {
      run++;
    }
  }
  if (run > 0 && run < 2) return false;
  return true;
}

function cellHits(ch: GridCell): number {
  if (ch === '1' || ch === 'x' || ch === 'm') return 1;
  if (ch === '2' || ch === 'h') return 2;
  if (ch === '3') return 3;
  return 0;
}

function countGridHits(half: readonly (readonly GridCell[])[]): number {
  let sum = 0;
  for (const row of half) {
    for (const ch of row) sum += cellHits(ch) * 2;
  }
  return sum;
}

function shuffleInPlace<T>(items: T[], rng: Rng): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return items;
}

function rollHp(isAccent: boolean, params: WaveParams, rng: Rng): '1' | '2' | '3' {
  const { hp1, hp2, hp3 } = params.hpWeights;
  const boost = isAccent ? 0.18 : 0;
  const r = Math.min(0.999999, rng.next() + boost);
  if (r < hp1) return '1';
  if (r < hp1 + hp2 || hp3 <= 0) return '2';
  return '3';
}

function countNeighbors(template: readonly (readonly TemplateCell[])[], r: number, c: number): number {
  let n = 0;
  const dirs = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const;
  for (const [dr, dc] of dirs) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr >= 0 && nr < template.length && nc >= 0 && nc < HALF_COLS && template[nr]![nc] !== '.') {
      n++;
    }
  }
  return n;
}

function canPlaceSliderAt(row: readonly GridCell[], c: number): boolean {
  if (row[c] !== '.') return false;
  let emptyCount = 0;
  for (let i = 0; i < HALF_COLS; i++) {
    if (row[i] === '.') emptyCount++;
  }
  if (emptyCount < 3) return false;
  const adjLeft = c > 0 && row[c - 1] === '.';
  const adjRight = c < HALF_COLS - 1 && row[c + 1] === '.';
  return adjLeft || adjRight;
}

function placeSpecials(
  half: GridCell[][],
  template: readonly (readonly TemplateCell[])[],
  params: WaveParams,
  rng: Rng,
): void {
  const rows = half.length;
  const solidAccent: Array<[number, number]> = [];
  const solidBody: Array<[number, number]> = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < HALF_COLS; c++) {
      if (template[r]![c] === 'A') solidAccent.push([r, c]);
      else if (template[r]![c] === 'B') solidBody.push([r, c]);
    }
  }
  shuffleInPlace(solidAccent, rng);
  shuffleInPlace(solidBody, rng);

  // 1. Sliding tabs ('m'): place 1 symmetric pair in a row with plenty of empty space
  if (params.unlocks.sliders && params.maxSpecials.sliders >= 2 && rng.next() < 0.7) {
    const candidates: Array<[number, number]> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < HALF_COLS; c++) {
        if (canPlaceSliderAt(half[r]!, c)) candidates.push([r, c]);
      }
    }
    if (candidates.length > 0) {
      const [r, c] = candidates[rng.int(0, candidates.length - 1)]!;
      half[r]![c] = 'm';
    }
  }

  const pickSolid = (preferCluster: boolean): Array<[number, number]> => {
    const all = [...solidAccent, ...solidBody];
    if (!preferCluster) return all;
    return all.sort((a, b) => countNeighbors(template, b[0], b[1]) - countNeighbors(template, a[0], a[1]));
  };

  // 2. Bombs ('x')
  if (params.unlocks.bombs && params.maxSpecials.bombs >= 2) {
    const pairs = rng.int(1, params.maxSpecials.bombs / 2);
    let placed = 0;
    for (const [r, c] of pickSolid(true)) {
      if (placed >= pairs) break;
      const ch = half[r]![c]!;
      if (ch === '1' || ch === '2' || ch === '3') {
        half[r]![c] = 'x';
        placed++;
      }
    }
  }

  // 3. Invisible ink ('h')
  if (params.unlocks.hidden && params.maxSpecials.hidden >= 2) {
    const pairs = rng.int(1, params.maxSpecials.hidden / 2);
    let placed = 0;
    for (const [r, c] of pickSolid(false)) {
      if (placed >= pairs) break;
      const ch = half[r]![c]!;
      if (ch === '1' || ch === '2' || ch === '3') {
        half[r]![c] = 'h';
        placed++;
      }
    }
  }

  // 4. Re-sketching ('r') - keep enough counting bricks
  if (params.unlocks.regen && params.maxSpecials.regen >= 2 && rng.next() < 0.75) {
    const pairs = rng.int(1, params.maxSpecials.regen / 2);
    let placed = 0;
    const candidates = pickSolid(false).filter(([r]) => r >= 1 && r <= rows - 1);
    for (const [r, c] of candidates) {
      if (placed >= pairs) break;
      const ch = half[r]![c]!;
      if (ch === '1' || ch === '2' || ch === '3') {
        half[r]![c] = 'r';
        placed++;
      }
    }
  }

  // 5. Metal clips ('#'): only short walls/caps, valid gaps >= 2, never seal bricks
  if (params.unlocks.clips && params.maxSpecials.clips >= 2 && rng.next() < 0.8) {
    const maxPairs = params.maxSpecials.clips / 2;
    const targetPairs = rng.int(1, maxPairs);
    const clipCandidates: Array<[number, number]> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < HALF_COLS; c++) {
        // Prefer edges/caps/top/mid shelves
        if (r === 0 || c === 0 || c === 2 || c === 4 || r === Math.floor(rows / 2)) {
          clipCandidates.push([r, c]);
        }
      }
    }
    shuffleInPlace(clipCandidates, rng);
    let placed = 0;
    for (const [r, c] of clipCandidates) {
      if (placed >= targetPairs) break;
      const prev = half[r]![c]!;
      if (prev === 'x' || prev === 'm' || prev === '#') continue;
      const clipsInHalfRow = half[r]!.filter((cell) => cell === '#').length;
      if (clipsInHalfRow >= 2) continue;

      half[r]![c] = '#';
      const mirroredRow = mirrorHalfRow(half[r]!);
      if (!hasValidClipGaps(mirroredRow)) {
        half[r]![c] = prev;
        continue;
      }
      const problems = validateLevel({ name: 'check', rows: toLevelRows(half) });
      if (problems.length > 0) {
        half[r]![c] = prev;
        continue;
      }
      placed++;
    }
  }
}

function calibrateHits(half: GridCell[][], params: WaveParams, rng: Rng): void {
  const rows = half.length;
  const allowHp3 = params.hpWeights.hp3 > 0;
  let hits = countGridHits(half);

  const allCoords: Array<[number, number]> = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < HALF_COLS; c++) allCoords.push([r, c]);
  }

  // Reduce if above maxHits
  if (hits > params.maxHits) {
    for (let pass = 0; pass < 2 && hits > params.targetHits + 4; pass++) {
      shuffleInPlace(allCoords, rng);
      for (const [r, c] of allCoords) {
        if (hits <= params.targetHits + 4) break;
        const ch = half[r]![c]!;
        if (ch === '3') {
          half[r]![c] = '2';
          hits -= 2;
        } else if (ch === '2') {
          half[r]![c] = '1';
          hits -= 2;
        }
      }
    }
    if (hits > params.maxHits) {
      for (const [r, c] of allCoords) {
        if (hits <= params.maxHits) break;
        if (half[r]![c] === 'h') {
          half[r]![c] = '1';
          hits -= 2;
        }
      }
    }
    if (hits > params.maxHits) {
      shuffleInPlace(allCoords, rng);
      for (const [r, c] of allCoords) {
        if (hits <= params.maxHits) break;
        if (half[r]![c] === '1') {
          half[r]![c] = '.';
          hits -= 2;
        }
      }
    }
  }

  // Increase if below minHits
  if (hits < params.minHits) {
    shuffleInPlace(allCoords, rng);
    for (const [r, c] of allCoords) {
      if (hits >= params.targetHits - 2) break;
      if (half[r]![c] === '1') {
        half[r]![c] = '2';
        hits += 2;
      }
    }
    if (hits < params.minHits && allowHp3) {
      shuffleInPlace(allCoords, rng);
      for (const [r, c] of allCoords) {
        if (hits >= params.targetHits - 2) break;
        if (half[r]![c] === '2') {
          half[r]![c] = '3';
          hits += 2;
        }
      }
    }
    if (hits < params.minHits) {
      // Symmetrically fill empty spots (avoid crowding slider rows)
      for (const [r, c] of allCoords) {
        if (hits >= params.minHits) break;
        if (half[r]!.includes('m')) continue;
        if (half[r]![c] === '.') {
          half[r]![c] = '1';
          if (hasValidClipGaps(mirrorHalfRow(half[r]!))) {
            hits += 2;
          } else {
            half[r]![c] = '.';
          }
        }
      }
    }
  }
}

function buildFallbackLevel(params: WaveParams): Level {
  const half: GridCell[][] = Array.from({ length: params.rows }, (_, r) =>
    Array.from({ length: HALF_COLS }, (__, c) => (r % 2 === 1 && c === 2 ? '.' : '1')),
  );
  let hits = countGridHits(half);
  for (let r = 0; r < params.rows && hits < params.targetHits; r++) {
    for (let c = 0; c < HALF_COLS && hits < params.targetHits; c++) {
      if (half[r]![c] === '1') {
        half[r]![c] = '2';
        hits += 2;
      }
    }
  }
  for (let r = params.rows - 1; r >= 0 && hits > params.maxHits; r--) {
    for (let c = HALF_COLS - 1; c >= 0 && hits > params.maxHits; c--) {
      if (half[r]![c] === '1') {
        half[r]![c] = '.';
        hits -= 2;
      }
    }
  }
  return { name: `Wave ${params.wave}`, rows: toLevelRows(half) };
}

function verifyCandidate(level: Level, params: WaveParams): boolean {
  if (validateLevel(level).length > 0) return false;
  if (level.rows.length !== params.rows) return false;

  let hits = 0;
  let bombs = 0;
  let sliders = 0;
  let clips = 0;
  let hidden = 0;
  let regen = 0;

  for (const row of level.rows) {
    if (row.length !== GRID_COLS) return false;
    if (!hasValidClipGaps(row)) return false;
    let rowClips = 0;
    let rowEmpty = 0;
    let rowSliders = 0;
    for (let c = 0; c < GRID_COLS; c++) {
      const ch = row[c] as GridCell;
      if (ch !== row[GRID_COLS - 1 - c]) return false;
      hits += cellHits(ch);
      if (ch === 'x') bombs++;
      else if (ch === 'm') {
        sliders++;
        rowSliders++;
      } else if (ch === '#') {
        clips++;
        rowClips++;
      } else if (ch === 'h') hidden++;
      else if (ch === 'r') regen++;
      else if (ch === '.') rowEmpty++;
    }
    if (rowClips > 4) return false;
    if (rowSliders > 0 && rowEmpty < 2) return false;
  }

  if (hits < params.minHits || hits > params.maxHits || hits > HARD_MAX_HITS) return false;
  if (bombs > params.maxSpecials.bombs) return false;
  if (sliders > params.maxSpecials.sliders) return false;
  if (clips > params.maxSpecials.clips) return false;
  if (hidden > params.maxSpecials.hidden) return false;
  if (regen > params.maxSpecials.regen) return false;

  return true;
}

/**
 * Generates a deterministic, left-right symmetric Endless-mode wave layout that passes `validateLevel`.
 */
export function generateWave(seed: number, wave: number): Level {
  const params = waveParams(wave);
  const name = `Wave ${params.wave}`;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const rng = createRng(mixSeed(seed, params.wave, attempt));
    const family = pickFamily(seed, params.wave, params.rows, attempt);
    const template = family.build(params.rows, rng);

    const half: GridCell[][] = template.map((row) =>
      row.map((cell) => {
        if (cell === '.') return '.';
        return rollHp(cell === 'A', params, rng);
      }),
    );

    placeSpecials(half, template, params, rng);
    calibrateHits(half, params, rng);

    const candidate: Level = { name, rows: toLevelRows(half) };
    if (verifyCandidate(candidate, params)) {
      return candidate;
    }
  }

  return buildFallbackLevel(params);
}
