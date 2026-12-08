import { CAMPAIGN, EFFECT_NAMES } from '../engine';
import type { BrickChange, BrickDyn, MoverState } from '../engine';
import type { CoopMessage } from '../net';
import type { CoopChoice } from '../ui/lobby';

/**
 * Co-op game messages (on top of the link's own handshake / ping, which carries PROTOCOL_VERSION).
 *
 *   Brick messages carry `ep`, the level / wave counter, so a late message from the previous level is dropped.
 *   hits     guest -> host   {ep, seq, changes:[{id, d, gone?, rev?}]}      local brick damage as hp deltas
 *   bricks   host  -> guest  {seq, changes:[{id, hp}|{id, gone}|{id, add, hp}|{id, hp, rev}]}  authoritative result
 *   movers   host  -> guest  {list:[{id, x, vx}]}                       moving-brick positions, 5 Hz
 *   snapshot host  -> guest  {bricks:[{id, x, hp, vx, hid?}]}           full resync after a reconnect
 *   ghost    both            {v, x, w, balls:[[x,y]], fx:[name], l, sc, rv?}  paddle / balls / lives / score / revive progress, 20 Hz
 *   out      both            {}   I am out of lives (spectating)
 *   revive   both            {}   you broke 12 bricks for me: I am back with 1 life
 *   cleared  host  -> guest  {}   the shared field is clear
 *   lost     host  -> guest  {}   both players are out
 *   pause / resume  both     {}   either player pauses both
 *   wave     host  -> guest  {n}  start endless wave n
 *   again    host  -> guest  {choice}  result card: play the chosen level / endless again
 *   final    both            {score}  final personal score for the result card
 * Unknown or malformed messages are ignored.
 */
export type CoopMsg =
  | { t: 'hits'; ep: number; seq: number; changes: BrickChange[] }
  | { t: 'bricks'; ep: number; seq: number; changes: BrickChange[] }
  | { t: 'movers'; ep: number; list: MoverState[] }
  | { t: 'snapshot'; ep: number; bricks: BrickDyn[] }
  | { t: 'ghost'; v: boolean; x: number; w: number; balls: [number, number][]; fx: string[]; l: number; sc: number; rv?: number }
  | { t: 'out' }
  | { t: 'revive' }
  | { t: 'cleared' }
  | { t: 'lost' }
  | { t: 'pause' }
  | { t: 'resume' }
  | { t: 'wave'; n: number }
  | { t: 'again'; choice: CoopChoice }
  | { t: 'final'; score: number };

export const MAX_CHANGES = 400;
const MAX_BALLS = 8;
const MAX_ID = 100_000;
const MAX_COORD = 5000;
const EFFECTS: ReadonlySet<string> = new Set(EFFECT_NAMES);

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown, lo: number, hi: number): number | null =>
  typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi ? x : null;
const int = (x: unknown, lo: number, hi: number): number | null => {
  const n = num(x, lo, hi);
  return n !== null && Number.isInteger(n) ? n : null;
};

export const r1 = (v: number): number => Math.round(v * 10) / 10;

function parseChange(raw: unknown): BrickChange | null {
  if (!isObj(raw)) return null;
  const id = int(raw.id, 0, MAX_ID);
  if (id === null) return null;
  const c: BrickChange = { id };
  if (raw.d !== undefined) {
    const d = int(raw.d, 0, 9);
    if (d === null) return null;
    c.d = d;
  }
  if (raw.hp !== undefined) {
    const hp = int(raw.hp, 0, 9);
    if (hp === null) return null;
    c.hp = hp;
  }
  if (raw.gone === true) c.gone = true;
  if (raw.rev === true) c.rev = true;
  if (raw.add === true) c.add = true;
  return c;
}

function parseChanges(raw: unknown): BrickChange[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_CHANGES) return null;
  const out: BrickChange[] = [];
  for (const r of raw) {
    const c = parseChange(r);
    if (!c) return null;
    out.push(c);
  }
  return out;
}

export function parseChoice(raw: unknown): CoopChoice | null {
  if (!isObj(raw)) return null;
  if (raw.kind === 'campaign') {
    const level = int(raw.level, 1, CAMPAIGN.length);
    return level === null ? null : { kind: 'campaign', level };
  }
  if (raw.kind === 'endless') {
    const seed = num(raw.seed, 0, 4294967295);
    return seed === null ? null : { kind: 'endless', seed: Math.floor(seed) >>> 0 };
  }
  return null;
}

/** Validates one received game message; null = ignore it. */
export function parseCoopMsg(raw: CoopMessage): CoopMsg | null {
  if (!isObj(raw) || typeof raw.t !== 'string') return null;
  switch (raw.t) {
    case 'hits':
    case 'bricks': {
      const ep = int(raw.ep, 0, 1e6);
      const seq = int(raw.seq, 0, 2 ** 31);
      const changes = parseChanges(raw.changes);
      return ep === null || seq === null || !changes ? null : { t: raw.t, ep, seq, changes };
    }
    case 'movers': {
      const ep = int(raw.ep, 0, 1e6);
      if (ep === null || !Array.isArray(raw.list) || raw.list.length > MAX_CHANGES) return null;
      const list: MoverState[] = [];
      for (const m of raw.list) {
        if (!isObj(m)) return null;
        const id = int(m.id, 0, MAX_ID);
        const x = num(m.x, -MAX_COORD, MAX_COORD);
        const vx = num(m.vx, -MAX_COORD, MAX_COORD);
        if (id === null || x === null || vx === null) return null;
        list.push({ id, x, vx });
      }
      return { t: 'movers', ep, list };
    }
    case 'snapshot': {
      const ep = int(raw.ep, 0, 1e6);
      if (ep === null || !Array.isArray(raw.bricks) || raw.bricks.length > MAX_CHANGES) return null;
      const bricks: BrickDyn[] = [];
      for (const b of raw.bricks) {
        if (!isObj(b)) return null;
        const id = int(b.id, 0, MAX_ID);
        const x = num(b.x, -MAX_COORD, MAX_COORD);
        const vx = num(b.vx, -MAX_COORD, MAX_COORD);
        const hp = int(b.hp, 1, 9);
        if (id === null || x === null || vx === null || hp === null) return null;
        bricks.push({ id, x, hp, vx, ...(b.hid === 1 ? { hid: 1 as const } : {}) });
      }
      return { t: 'snapshot', ep, bricks };
    }
    case 'ghost': {
      const l = int(raw.l, 0, 99);
      const sc = num(raw.sc, 0, 1e9);
      if (l === null || sc === null) return null;
      const rv = int(raw.rv, 0, 99) ?? undefined;
      if (raw.v !== true) return { t: 'ghost', v: false, x: 0, w: 0, balls: [], fx: [], l, sc, ...(rv !== undefined ? { rv } : {}) };
      const x = num(raw.x, -MAX_COORD, MAX_COORD);
      const w = num(raw.w, 10, 1000);
      if (x === null || w === null || !Array.isArray(raw.balls) || raw.balls.length > MAX_BALLS) return null;
      const balls: [number, number][] = [];
      for (const b of raw.balls) {
        if (!Array.isArray(b) || b.length !== 2) return null;
        const bx = num(b[0], -MAX_COORD, MAX_COORD);
        const by = num(b[1], -MAX_COORD, MAX_COORD);
        if (bx === null || by === null) return null;
        balls.push([bx, by]);
      }
      const fx = Array.isArray(raw.fx) ? raw.fx.filter((n): n is string => typeof n === 'string' && EFFECTS.has(n)).slice(0, 12) : [];
      return { t: 'ghost', v: true, x, w, balls, fx, l, sc, ...(rv !== undefined ? { rv } : {}) };
    }
    case 'out':
    case 'revive':
    case 'cleared':
    case 'lost':
    case 'pause':
    case 'resume':
      return { t: raw.t };
    case 'wave': {
      const n = int(raw.n, 1, 999);
      return n === null ? null : { t: 'wave', n };
    }
    case 'again': {
      const choice = parseChoice(raw.choice);
      return choice ? { t: 'again', choice } : null;
    }
    case 'final': {
      const score = num(raw.score, 0, 1e9);
      return score === null ? null : { t: 'final', score: Math.round(score) };
    }
    default:
      return null;
  }
}
