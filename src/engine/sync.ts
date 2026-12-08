import { CONFIG as C } from './config';
import { checkWin, counts } from './bricks';
import { applyPaddleWidth } from './paddle';
import { newStuckBall, type Brick, type GameEvent, type World } from './state';

/**
 * Pure helpers for co-op brick sync (no behaviour change for solo play).
 *
 * One `BrickChange` shape serves both directions; a sender fills only the fields its message uses:
 *  - guest -> host `hits`:    `{id, d, gone?, rev?}`   (d = hp removed; deltas so two players' hits both count)
 *  - host -> guest `bricks`:  `{id, hp}` | `{id, gone}` | `{id, add, hp}` | `{id, hp, rev}` (authoritative results)
 */
export interface BrickChange {
  id: number;
  /** hp removed from the brick (hits). */
  d?: number;
  /** Resulting hp (authoritative states). */
  hp?: number;
  /** The brick is gone. */
  gone?: true;
  /** A hidden brick was revealed (hp becomes 1). */
  rev?: true;
  /** A regenerating brick re-formed with `hp`. */
  add?: true;
}

export const hitOf = (c: BrickChange): BrickChange => ({
  id: c.id,
  ...(c.d ? { d: c.d } : {}),
  ...(c.gone ? { gone: true as const } : {}),
  ...(c.rev ? { rev: true as const } : {}),
});

export const stateOf = (c: BrickChange): BrickChange => ({
  id: c.id,
  ...(c.add ? { add: true as const, hp: c.hp ?? 1 } : c.gone ? { gone: true as const } : { hp: c.hp ?? 0 }),
  ...(c.rev && !c.gone && !c.add ? { rev: true as const } : {}),
});

/** Static copy of every brick at level load: the shape a regenerating brick re-forms from. */
export function brickTemplates(w: Pick<World, 'bricks'>): Map<number, Brick> {
  return new Map(w.bricks.map((b) => [b.id, { ...b }]));
}

/** Ids of the bricks that must be cleared to win (not steel, not regen). */
export function countingIds(templates: ReadonlyMap<number, Brick>): Set<number> {
  const s = new Set<number>();
  for (const [id, b] of templates) if (counts(b)) s.add(id);
  return s;
}

/** Number of counting bricks the LOCAL player broke in these events (partner-applied breaks do not count). */
export function localCountingBreaks(events: readonly GameEvent[], ids: ReadonlySet<number>): number {
  let n = 0;
  for (const e of events) if (e.type === 'brickBreak' && !e.remote && e.brickId !== undefined && ids.has(e.brickId)) n++;
  return n;
}

export interface RemoteOpts {
  /** Shapes for re-adding regenerating bricks. */
  templates?: ReadonlyMap<number, Brick>;
  /** Host: a removed regenerating brick starts its re-form timer here. */
  regen?: boolean;
}

const cxOf = (k: Brick): number => k.x + k.w / 2;
const cyOf = (k: Brick): number => k.y + k.h / 2;

/**
 * Applies brick changes that came from the partner. Idempotent (a brick already gone ignores later hits; hp only
 * ever drops). No score, drops, combo, speed gain or win check happens here; render events are emitted (flagged
 * `remote`) so the break effects still play. Returns the resulting authoritative states of what actually changed.
 */
export function applyRemoteBricks(w: World, changes: readonly BrickChange[], opts: RemoteOpts = {}): BrickChange[] {
  const out: BrickChange[] = [];
  for (const c of changes) {
    const i = w.bricks.findIndex((b) => b.id === c.id);
    if (c.add) {
      if (i >= 0) continue;
      const tpl = opts.templates?.get(c.id) ?? w.ghosts.find((g) => g.brick.id === c.id)?.brick;
      if (!tpl) continue;
      w.ghosts = w.ghosts.filter((g) => g.brick.id !== c.id);
      const k: Brick = { ...tpl, hp: Math.max(1, Math.min(tpl.maxHp, c.hp ?? tpl.maxHp)), hidden: false, streakHits: 0 };
      w.bricks.push(k);
      w.events.push({ type: 'regen', x: cxOf(k), y: cyOf(k), brickId: k.id, remote: true });
      out.push({ id: k.id, add: true, hp: k.hp });
      continue;
    }
    if (i < 0) continue;
    const k = w.bricks[i];
    let remove = c.gone === true;
    let changed = false;
    if (!remove && k.type !== 'steel') {
      if (c.rev && k.hidden) {
        k.hidden = false;
        k.hp = Math.min(k.hp, 1);
        w.events.push({ type: 'reveal', x: cxOf(k), y: cyOf(k), brickId: k.id, remote: true });
        out.push({ id: k.id, hp: k.hp, rev: true });
        continue;
      }
      const before = k.hp;
      if (c.hp !== undefined) k.hp = Math.min(k.hp, c.hp);
      else if (c.d !== undefined && c.d > 0) k.hp -= c.d;
      if (k.hp <= 0) remove = true;
      else changed = k.hp < before;
    }
    if (remove) {
      w.bricks.splice(i, 1);
      w.blasts = w.blasts.filter((b) => b.brickId !== k.id);
      if (k.type === 'steel') w.events.push({ type: 'clipPop', x: cxOf(k), y: cyOf(k), brickId: k.id, remote: true });
      else {
        w.events.push({ type: 'brickBreak', x: cxOf(k), y: cyOf(k), brickId: k.id, remote: true });
        if (k.type === 'explosive') w.events.push({ type: 'explode', x: cxOf(k), y: cyOf(k), brickId: k.id, remote: true });
      }
      if (k.type === 'regen' && opts.regen && !w.ghosts.some((g) => g.brick.id === k.id)) {
        w.ghosts.push({ brick: { ...k, hp: k.maxHp, hidden: false, streakHits: 0 }, timer: C.regenDelay });
      }
      k.hp = 0;
      out.push({ id: k.id, gone: true });
    } else if (changed) {
      w.events.push({ type: 'brickHit', x: cxOf(k), y: cyOf(k), brickId: k.id, remote: true });
      out.push({ id: k.id, hp: k.hp });
    }
  }
  return out;
}

/** Remembers each brick's last known hp / hidden flag and reports what changed since (local play and applied partner changes). */
export class BrickTracker {
  private known = new Map<number, { hp: number; hidden: boolean }>();

  /** Baseline = the world as it is now. */
  reset(w: Pick<World, 'bricks'>): void {
    this.known.clear();
    for (const b of w.bricks) this.known.set(b.id, { hp: b.hp, hidden: b.hidden });
  }

  /** Local changes since the last call (damage, reveals, removals, regen re-forms) with both the delta and the result. */
  diff(w: Pick<World, 'bricks'>): BrickChange[] {
    const out: BrickChange[] = [];
    const present = new Set<number>();
    for (const b of w.bricks) {
      present.add(b.id);
      const o = this.known.get(b.id);
      if (!o) {
        out.push({ id: b.id, add: true, hp: b.hp });
      } else if (o.hidden && !b.hidden) {
        out.push({ id: b.id, d: Math.max(0, o.hp - b.hp), hp: b.hp, rev: true });
      } else if (b.hp < o.hp) {
        out.push({ id: b.id, d: o.hp - b.hp, hp: b.hp });
      } else continue;
      this.known.set(b.id, { hp: b.hp, hidden: b.hidden });
    }
    for (const [id, o] of this.known) {
      if (present.has(id)) continue;
      out.push({ id, d: o.hp, gone: true });
      this.known.delete(id);
    }
    return out;
  }

  /** Applies partner changes and adopts their result as known, so they are never reported back as local changes. */
  applyRemote(w: World, changes: readonly BrickChange[], opts: RemoteOpts = {}): BrickChange[] {
    const out = applyRemoteBricks(w, changes, opts);
    for (const c of changes) {
      const b = w.bricks.find((o) => o.id === c.id);
      if (b) this.known.set(b.id, { hp: b.hp, hidden: b.hidden });
      else this.known.delete(c.id);
    }
    return out;
  }
}

/** True when no brick that has to be cleared is left. */
export const fieldClear = (w: Pick<World, 'bricks'>): boolean => !w.bricks.some(counts);

/** Win check after partner changes were applied (awards the win bonus once, only to a living player). */
export function winIfClear(w: World): void {
  if (fieldClear(w)) checkWin(w, w.width / 2, w.height / 2);
}

export interface MoverState {
  id: number;
  x: number;
  vx: number;
}

const r1 = (v: number): number => Math.round(v * 10) / 10;

export const exportMovers = (w: Pick<World, 'bricks'>): MoverState[] =>
  w.bricks.filter((b) => b.type === 'moving').map((b) => ({ id: b.id, x: r1(b.x), vx: r1(b.vx) }));

/** Host positions win: a small drift is eased out, a big one snapped. */
export function applyMovers(w: Pick<World, 'bricks'>, list: readonly MoverState[]): void {
  for (const m of list) {
    const b = w.bricks.find((o) => o.id === m.id && o.type === 'moving');
    if (!b) continue;
    b.x = Math.abs(m.x - b.x) > 24 ? m.x : b.x + (m.x - b.x) * 0.6;
    b.vx = m.vx;
  }
}

/** Compact dynamic state of one brick for the full resync. */
export interface BrickDyn {
  id: number;
  x: number;
  hp: number;
  vx: number;
  hid?: 1;
}

export const exportBricks = (w: Pick<World, 'bricks'>): BrickDyn[] =>
  w.bricks.map((b) => ({ id: b.id, x: r1(b.x), hp: b.hp, vx: r1(b.vx), ...(b.hidden ? { hid: 1 as const } : {}) }));

/** Replaces the brick field with the host's: bricks the host no longer has are removed, missing ones re-added from templates. */
export function importBricks(w: World, list: readonly BrickDyn[], templates: ReadonlyMap<number, Brick>): void {
  const want = new Map(list.map((d) => [d.id, d]));
  w.bricks = w.bricks.filter((b) => want.has(b.id));
  for (const b of w.bricks) {
    const d = want.get(b.id)!;
    b.hp = d.hp;
    b.x = d.x;
    b.vx = d.vx;
    b.hidden = d.hid === 1;
  }
  const have = new Set(w.bricks.map((b) => b.id));
  for (const d of list) {
    const tpl = templates.get(d.id);
    if (have.has(d.id) || !tpl) continue;
    w.bricks.push({ ...tpl, hp: d.hp, x: d.x, vx: d.vx, hidden: d.hid === 1, streakHits: 0 });
  }
  w.ghosts = w.ghosts.filter((g) => !want.has(g.brick.id));
  w.blasts = w.blasts.filter((b) => want.has(b.brickId));
}

/** Out of lives -> back in with one life and a fresh serve (partner earned the revive). */
export function reviveWorld(w: World): boolean {
  if (w.status !== 'gameover') return false;
  w.lives = 1;
  w.status = 'serve';
  w.speed = w.startSpeed;
  w.drops = [];
  w.bolts = [];
  w.effects = {};
  w.combo = 0;
  w.net = false;
  w.stapleCd = 0;
  applyPaddleWidth(w);
  const ball = newStuckBall();
  ball.x = w.paddle.x;
  ball.y = w.paddle.y - ball.r;
  w.balls = [ball];
  return true;
}
