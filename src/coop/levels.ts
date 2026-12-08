import { CAMPAIGN, createWorld, generateWave, type Level, type PowerType, type World } from '../engine';
import { RUN_LIVES } from '../game/run';
import { waveStartSpeed } from '../game/endless';
import type { CoopChoice } from '../ui/lobby';

export interface CoopWorldOpts {
  seed?: number;
  /** Carried in from the previous endless wave. */
  lives?: number;
  score?: number;
  forcedPower?: PowerType;
  dropChance?: number;
}

/** The level a co-op choice plays (`wave` only matters for Endless). */
export function coopLevel(choice: CoopChoice, wave = 1): Level {
  return choice.kind === 'campaign' ? CAMPAIGN[choice.level - 1] : generateWave(choice.seed, wave);
}

/** HUD label such as 'LV 4' / 'WAVE 4'. */
export const coopLabel = (choice: CoopChoice, wave: number): string => (choice.kind === 'campaign' ? `LV ${choice.level}` : `WAVE ${wave}`);

/** One player's World for a co-op level (own lives / score; the brick field is identical on both devices). */
export function coopWorld(choice: CoopChoice, wave: number, o: CoopWorldOpts = {}): World {
  const level = coopLevel(choice, wave);
  const featured = choice.kind === 'campaign' ? CAMPAIGN[choice.level - 1].featured : undefined;
  return createWorld(level, {
    seed: o.seed ?? ((Date.now() ^ (Math.random() * 2 ** 32)) >>> 0),
    lives: Math.max(1, o.lives ?? RUN_LIVES),
    score: o.score ?? 0,
    levelIndex: choice.kind === 'campaign' ? choice.level - 1 : wave,
    ...(choice.kind === 'endless' ? { startSpeed: waveStartSpeed(wave) } : {}),
    ...(featured ? { featured } : {}),
    ...(o.forcedPower ? { forcedPower: o.forcedPower } : {}),
    ...(o.dropChance !== undefined ? { dropChance: o.dropChance } : {}),
  });
}
