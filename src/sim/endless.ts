import { createWorld, drainEvents, generateWave, step } from '../engine';
import { waveStartSpeed } from '../game/endless';
import { BOT_SKILLS, createBot, type BotSkill } from './bots';
import { SIM_DT } from './run';
import { percentile } from './summary';

export const ENDLESS_MAX_WAVES = 60;
export const ENDLESS_MAX_SEC = 3600;
/** A single wave that takes longer than this (game seconds) is treated as stuck and ends the run. */
export const ENDLESS_WAVE_CAP_SEC = 400;

export interface EndlessSpec {
  id: string;
  bot: BotSkill;
}

export interface EndlessOpts {
  bot: BotSkill;
  /** Run number; mixed into the layout seed and the bot seed. */
  seed: number;
  maxWaves?: number;
  maxTimeSec?: number;
}

export interface EndlessResult {
  caseId: string;
  bot: BotSkill;
  seed: number;
  /** Layout seed fed to generateWave. */
  layoutSeed: number;
  outcome: 'gameover' | 'waveCap' | 'timeCap';
  wavesCleared: number;
  /** Wave the run ended on (cleared + 1 when it ended by game over). */
  waveReached: number;
  score: number;
  timeSec: number;
  /** Lives lost in each wave played, "w1;w2;..." (index = wave - 1). */
  deathsPerWave: string;
}

function fnv(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h ^ (h >>> 15)) >>> 0;
}

const r3 = (v: number): number => Math.round(v * 1e3) / 1e3;

/** Plays waves back to back (lives and score carried, per-wave start speed) until game over or a cap. */
export function runEndless(o: EndlessOpts): EndlessResult {
  const maxWaves = o.maxWaves ?? ENDLESS_MAX_WAVES;
  const maxTime = o.maxTimeSec ?? ENDLESS_MAX_SEC;
  const layoutSeed = fnv(`endless|${o.seed}`) || 1;
  const caseId = `endless|${o.bot}`;
  let lives = 3;
  let score = 0;
  let time = 0;
  let cleared = 0;
  let outcome: EndlessResult['outcome'] = 'gameover';
  const deaths: number[] = [];

  for (let wave = 1; wave <= maxWaves; wave++) {
    const world = createWorld(generateWave(layoutSeed, wave), {
      seed: fnv(`${layoutSeed}|w${wave}`) || 1,
      lives,
      score,
      levelIndex: wave,
      startSpeed: waveStartSpeed(wave),
    });
    const bot = createBot(o.bot, fnv(`${o.seed}|${o.bot}|${wave}`));
    const cap = Math.min(ENDLESS_WAVE_CAP_SEC, maxTime - time);
    let lost = 0;
    while (world.time < cap && (world.status === 'serve' || world.status === 'playing')) {
      step(world, bot.act(world, SIM_DT), SIM_DT);
      for (const e of drainEvents(world)) if (e.type === 'lifeLost') lost++;
    }
    time += world.time;
    score = world.score;
    deaths.push(lost);
    if (world.status === 'won') {
      cleared++;
      lives = world.lives;
      if (wave === maxWaves) outcome = 'waveCap';
      else if (time >= maxTime) {
        outcome = 'timeCap';
        break;
      }
      continue;
    }
    outcome = world.status === 'gameover' ? 'gameover' : 'timeCap';
    break;
  }
  return {
    caseId,
    bot: o.bot,
    seed: o.seed,
    layoutSeed,
    outcome,
    wavesCleared: cleared,
    waveReached: outcome === 'gameover' ? cleared + 1 : cleared,
    score,
    timeSec: r3(time),
    deathsPerWave: deaths.join(';'),
  };
}

/** One entry per bot, optionally filtered; throws on unknown names. */
export function buildEndlessCases(bots?: string[]): EndlessSpec[] {
  const list = bots && bots.length ? bots : BOT_SKILLS;
  for (const b of list) if (!(BOT_SKILLS as readonly string[]).includes(b)) throw new Error(`Unknown bot "${b}". Choose from: ${BOT_SKILLS.join(', ')}`);
  return list.map((b) => ({ id: `endless|${b}`, bot: b as BotSkill }));
}

export const runEndlessCase = (c: EndlessSpec, seed: number): EndlessResult => runEndless({ bot: c.bot, seed });

export const ENDLESS_CSV_COLUMNS: readonly (keyof EndlessResult)[] = [
  'caseId', 'bot', 'seed', 'layoutSeed', 'outcome', 'wavesCleared', 'waveReached', 'score', 'timeSec', 'deathsPerWave',
];
export const endlessCsvHeader = (): string => ENDLESS_CSV_COLUMNS.join(',');
export const endlessCsvRow = (r: EndlessResult): string => ENDLESS_CSV_COLUMNS.map((c) => String(r[c])).join(',');

export interface EndlessSummary {
  bot: string;
  runs: number;
  waveMedian: number;
  waveP10: number;
  waveP90: number;
  /** Median over runs of game seconds per wave played. */
  timePerWaveMedian: number;
  scoreMedian: number;
  capped: number;
  /** Mean lives lost per wave, by wave number (index 0 = wave 1), over runs that played that wave. */
  deathsByWave: number[];
}

export function summarizeEndless(results: readonly EndlessResult[]): EndlessSummary[] {
  const bots = [...new Set(results.map((r) => r.bot))];
  return bots.map((bot) => {
    const rs = results.filter((r) => r.bot === bot);
    const waves = rs.map((r) => r.waveReached).sort((a, b) => a - b);
    const per = rs.map((r) => r.timeSec / Math.max(1, r.deathsPerWave.split(';').length)).sort((a, b) => a - b);
    const scores = rs.map((r) => r.score).sort((a, b) => a - b);
    const sums: number[] = [];
    const counts: number[] = [];
    for (const r of rs) {
      r.deathsPerWave.split(';').forEach((d, i) => {
        sums[i] = (sums[i] ?? 0) + Number(d);
        counts[i] = (counts[i] ?? 0) + 1;
      });
    }
    return {
      bot,
      runs: rs.length,
      waveMedian: r3(percentile(waves, 0.5)),
      waveP10: r3(percentile(waves, 0.1)),
      waveP90: r3(percentile(waves, 0.9)),
      timePerWaveMedian: r3(percentile(per, 0.5)),
      scoreMedian: r3(percentile(scores, 0.5)),
      capped: rs.filter((r) => r.outcome !== 'gameover').length,
      deathsByWave: sums.map((s, i) => r3(s / counts[i]!)),
    };
  });
}
