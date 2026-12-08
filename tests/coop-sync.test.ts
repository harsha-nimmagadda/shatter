import { describe, expect, it } from 'vitest';
import {
  BrickTracker, CAMPAIGN, LEVEL_1, applyRemoteBricks, createWorld, damageBrick, drainEvents, step, updateGhosts, reviveWorld,
  type Level, type World,
} from '../src/engine';
import { createBot, type BotSkill } from '../src/sim/bots';
import { SIM_DT } from '../src/sim/run';
import { BotPartner } from '../src/coop/bot';
import { createLoopback } from '../src/coop/loopback';
import { CoopSession, REVIVE_BREAKS, type CoopHooks } from '../src/coop/session';
import { parseCoopMsg } from '../src/coop/protocol';
import { GhostBuffer } from '../src/coop/ghost';
import { coopWorld } from '../src/coop/levels';

interface Rig {
  hw: World;
  gw: World;
  hs: CoopSession;
  gs: CoopSession;
  lb: ReturnType<typeof createLoopback>;
  now: () => number;
  frame(): void;
  log: string[];
}

function rig(level: Level, hHooks: CoopHooks = {}, gHooks: CoopHooks = {}): Rig {
  const lb = createLoopback('Host', 'Guest');
  let t = 0;
  const clock = (): number => t;
  const hw = createWorld(level, { seed: 11 });
  const gw = createWorld(level, { seed: 22 });
  const log: string[] = [];
  const hs = new CoopSession({ role: 'host', link: lb.a, world: hw, clock, hooks: { cleared: () => log.push('h:cleared'), lost: () => log.push('h:lost'), ...hHooks } });
  const gs = new CoopSession({ role: 'guest', link: lb.b, world: gw, clock, hooks: { cleared: () => log.push('g:cleared'), lost: () => log.push('g:lost'), ...gHooks } });
  return {
    hw, gw, hs, gs, lb, log, now: clock,
    frame() {
      t += 16.7;
      lb.pump();
      hs.frame(drainEvents(hw));
      gs.frame(drainEvents(gw));
      lb.pump();
    },
  };
}

const snap = (w: World): string => JSON.stringify(w.bricks.map((b) => [b.id, b.hp, b.hidden]).sort((a, b) => (a[0] as number) - (b[0] as number)));

describe('applyRemoteBricks', () => {
  it('is idempotent and has no local side effects', () => {
    const w = createWorld(LEVEL_1, { seed: 3 });
    w.status = 'playing';
    const target = w.bricks.find((b) => b.hp === 3)!;
    const other = w.bricks.find((b) => b.hp === 1 && b.type === 'normal')!;
    const before = { score: w.score, drops: w.drops.length, speed: w.speed, combo: w.combo, lives: w.lives, status: w.status };
    const ch = [{ id: target.id, d: 1 }, { id: other.id, d: 1, gone: true as const }];
    const r1 = applyRemoteBricks(w, ch);
    expect(r1).toEqual([{ id: target.id, hp: 2 }, { id: other.id, gone: true }]);
    expect(target.hp).toBe(2);
    expect(w.bricks.includes(other)).toBe(false);
    // second application of the gone change does nothing; hp deltas stack (a new hit), authoritative hp does not
    const r2 = applyRemoteBricks(w, [{ id: other.id, d: 1, gone: true }]);
    expect(r2).toEqual([]);
    applyRemoteBricks(w, [{ id: target.id, hp: 2 }, { id: target.id, hp: 2 }]);
    expect(target.hp).toBe(2);
    expect({ score: w.score, drops: w.drops.length, speed: w.speed, combo: w.combo, lives: w.lives, status: w.status }).toEqual(before);
    const evs = drainEvents(w);
    expect(evs.some((e) => e.type === 'brickBreak' && e.remote && e.brickId === other.id)).toBe(true);
  });

  it('does not win or give the win bonus by itself', () => {
    const w = createWorld({ name: 't', rows: ['1.........'] }, { seed: 1 });
    w.status = 'playing';
    applyRemoteBricks(w, [{ id: 0, gone: true }]);
    expect(w.status).toBe('playing');
    expect(w.score).toBe(0);
  });

  it('tracker does not report applied partner changes back', () => {
    const w = createWorld(LEVEL_1, { seed: 3 });
    const t = new BrickTracker();
    t.reset(w);
    const b = w.bricks[0];
    t.applyRemote(w, [{ id: b.id, d: 1 }]);
    expect(t.diff(w)).toEqual([]);
    damageBrick(w, w.bricks[1], 1);
    expect(t.diff(w).map((c) => c.id)).toEqual([w.bricks[1].id]);
  });

  it('reviveWorld brings back an out player with one life', () => {
    const w = createWorld(LEVEL_1, { seed: 3, lives: 1 });
    expect(reviveWorld(w)).toBe(false);
    w.status = 'gameover';
    w.lives = 0;
    w.balls = [];
    expect(reviveWorld(w)).toBe(true);
    expect(w.lives).toBe(1);
    expect(w.status).toBe('serve');
    expect(w.balls).toHaveLength(1);
  });
});

describe('protocol validation', () => {
  it('ignores malformed messages', () => {
    expect(parseCoopMsg({ t: 'hits', ep: 1, seq: 1, changes: [{ id: -1 }] })).toBeNull();
    expect(parseCoopMsg({ t: 'hits', ep: 1, seq: 1, changes: 'x' })).toBeNull();
    expect(parseCoopMsg({ t: 'ghost', v: true, x: NaN, w: 96, balls: [], fx: [], l: 3, sc: 0 })).toBeNull();
    expect(parseCoopMsg({ t: 'ghost', v: true, x: 10, w: 96, balls: [[1]], fx: [], l: 3, sc: 0 })).toBeNull();
    expect(parseCoopMsg({ t: 'wave', n: 0 })).toBeNull();
    expect(parseCoopMsg({ t: 'nope' })).toBeNull();
    expect(parseCoopMsg({ t: 'again', choice: { kind: 'campaign', level: 99 } })).toBeNull();
    expect(parseCoopMsg({ t: 'bricks', ep: 1, seq: 2, changes: [{ id: 3, hp: 1 }, { id: 4, gone: true }] })).not.toBeNull();
    expect(parseCoopMsg({ t: 'ghost', v: true, x: 10, w: 96, balls: [[1, 2]], fx: ['ruler', 'bogus'], l: 3, sc: 0 })).toMatchObject({ fx: ['ruler'] });
  });
});

describe('ghost buffer', () => {
  it('interpolates between snapshots and holds the newest', () => {
    const g = new GhostBuffer();
    g.push(0, { v: true, x: 100, w: 96, balls: [[0, 0]], fx: [] });
    g.push(100, { v: true, x: 200, w: 96, balls: [[100, 50]], fx: [] });
    expect(g.sample(50)!.x).toBeCloseTo(150);
    expect(g.sample(50)!.balls[0][1]).toBeCloseTo(25);
    expect(g.sample(500)!.x).toBe(200);
    expect(g.sample(-5)!.x).toBe(100);
  });
});

describe('co-op sync over the link', () => {
  it('hits from both sides converge to the same brick state', () => {
    const r = rig(LEVEL_1);
    r.hw.status = r.gw.status = 'playing';
    const shared = r.hw.bricks.find((b) => b.hp === 3)!.id;
    const ids = r.hw.bricks.filter((b) => b.type === 'normal' && b.id !== shared).map((b) => b.id);
    // host hits some bricks, guest hits others, and both hit one shared 3hp brick
    const get = (w: World, id: number) => w.bricks.find((b) => b.id === id)!;
    damageBrick(r.hw, get(r.hw, ids[0]), 1);
    damageBrick(r.gw, get(r.gw, ids[5]), 1);
    damageBrick(r.hw, get(r.hw, shared), 1);
    damageBrick(r.gw, get(r.gw, shared), 1);
    for (let i = 0; i < 6; i++) r.frame();
    expect(snap(r.gw)).toBe(snap(r.hw));
    expect(get(r.hw, shared).hp).toBe(1); // both hits counted
    expect(r.hw.score).toBeGreaterThan(0);
  });

  it('simultaneous hits on the same last-hp brick produce one removal', () => {
    const r = rig({ name: 't', rows: ['1.1.......'] });
    r.hw.status = r.gw.status = 'playing';
    const brickMsgs: unknown[] = [];
    const orig = r.lb.b.onMessage!;
    r.lb.b.onMessage = (m) => {
      if (m.t === 'bricks') brickMsgs.push(m);
      orig(m);
    };
    damageBrick(r.hw, r.hw.bricks[0], 1);
    damageBrick(r.gw, r.gw.bricks[0], 1);
    for (let i = 0; i < 4; i++) r.frame();
    expect(r.hw.bricks.map((b) => b.id)).toEqual([1]);
    expect(r.gw.bricks.map((b) => b.id)).toEqual([1]);
    const gone = brickMsgs.flatMap((m) => (m as { changes: { id: number; gone?: boolean }[] }).changes).filter((c) => c.id === 0 && c.gone);
    expect(gone).toHaveLength(1);
  });

  it('regenerating bricks re-form on the host only and are re-added to the guest by the host', () => {
    const lvl: Level = { name: 't', rows: ['r1........'] };
    const r = rig(lvl);
    r.hw.status = r.gw.status = 'playing';
    const regenId = r.gw.bricks.find((b) => b.type === 'regen')!.id;
    damageBrick(r.gw, r.gw.bricks.find((b) => b.id === regenId)!, 1);
    r.frame();
    r.frame();
    expect(r.gw.ghosts).toHaveLength(0); // the guest never re-forms it itself
    expect(r.hw.ghosts).toHaveLength(1); // the host schedules the re-form
    expect(r.hw.bricks.some((b) => b.id === regenId)).toBe(false);
    expect(r.gw.bricks.some((b) => b.id === regenId)).toBe(false);
    r.hw.ghosts[0].timer = 0;
    updateGhosts(r.hw, 0.01);
    for (let i = 0; i < 4; i++) r.frame();
    expect(r.hw.bricks.some((b) => b.id === regenId)).toBe(true);
    expect(r.gw.bricks.some((b) => b.id === regenId)).toBe(true);
    expect(snap(r.gw)).toBe(snap(r.hw));
  });

  it('detects field clear on the host and tells the guest; a hit on a gone brick is ignored', () => {
    const r = rig({ name: 't', rows: ['1.2.......'] });
    r.hw.status = r.gw.status = 'playing';
    damageBrick(r.gw, r.gw.bricks[0], 1);
    damageBrick(r.hw, r.hw.bricks[1], 2);
    damageBrick(r.gw, r.gw.bricks[1] ?? r.gw.bricks[0], 2);
    for (let i = 0; i < 6; i++) r.frame();
    expect(r.hs.outcome).toBe('cleared');
    expect(r.gs.outcome).toBe('cleared');
    expect(r.log).toEqual(expect.arrayContaining(['h:cleared', 'g:cleared']));
    expect(r.hw.status).toBe('won');
  });

  it('revives an out player after 12 counting breaks by the partner; lost only when both are out', () => {
    const rows = Array.from({ length: 4 }, () => '1111111111');
    const revived: string[] = [];
    const r = rig({ name: 't', rows }, {}, { revived: () => revived.push('g') });
    r.hw.status = r.gw.status = 'playing';
    // guest runs out of lives
    r.gw.status = 'gameover';
    r.gw.lives = 0;
    r.gw.balls = [];
    r.frame();
    r.frame();
    expect(r.hs.partnerOut).toBe(true);
    expect(r.hs.outcome).toBe('playing');
    // host breaks 11 bricks: not yet
    for (let i = 0; i < REVIVE_BREAKS - 1; i++) {
      damageBrick(r.hw, r.hw.bricks[0], 1);
      r.frame();
    }
    expect(r.gw.status).toBe('gameover');
    damageBrick(r.hw, r.hw.bricks[0], 1);
    r.frame();
    r.frame();
    expect(r.gw.status).toBe('serve');
    expect(r.gw.lives).toBe(1);
    expect(revived).toEqual(['g']);
    // now both out -> lost (host decides)
    r.hw.status = 'gameover';
    r.hw.lives = 0;
    r.hw.balls = [];
    r.gw.status = 'gameover';
    r.gw.lives = 0;
    r.gw.balls = [];
    for (let i = 0; i < 4; i++) r.frame();
    expect(r.hs.outcome).toBe('lost');
    expect(r.gs.outcome).toBe('lost');
  });

  it('is not lost while only one player is out', () => {
    const r = rig({ name: 't', rows: ['1111111111'] });
    r.hw.status = r.gw.status = 'playing';
    r.hw.status = 'gameover';
    r.hw.lives = 0;
    r.hw.balls = [];
    for (let i = 0; i < 6; i++) r.frame();
    expect(r.hs.outcome).toBe('playing');
    expect(r.gs.outcome).toBe('playing');
    expect(r.gs.partnerOut).toBe(true);
  });

  it('pause and resume reach the partner; ghosts and lives are exchanged', () => {
    const calls: string[] = [];
    const r = rig(LEVEL_1, {}, { pause: () => calls.push('pause'), resume: () => calls.push('resume') });
    r.hs.sendPause();
    r.hs.sendResume();
    r.lb.pump();
    expect(calls).toEqual(['pause', 'resume']);
    r.hw.paddle.x = 123.456;
    r.hw.lives = 2;
    for (let i = 0; i < 12; i++) r.frame();
    expect(r.gs.partnerLives).toBe(2);
    expect(r.gs.ghost()!.x).toBeCloseTo(123.5, 1);
  });

  it('continues solo when the partner is lost and loses when out alone', () => {
    const r = rig({ name: 't', rows: ['1111111111'] });
    r.hw.status = r.gw.status = 'playing';
    r.lb.b.setStatus('lost');
    expect(r.gs.partnerGone).toBe(true);
    expect(r.gs.ghost()).toBeNull();
    r.gw.status = 'gameover';
    r.gw.lives = 0;
    r.gw.balls = [];
    r.frame();
    expect(r.gs.outcome).toBe('lost');
  });

  it('resyncs the field with a snapshot after a reconnect', () => {
    const r = rig(LEVEL_1);
    r.hw.status = r.gw.status = 'playing';
    r.lb.a.setStatus('reconnecting');
    r.lb.b.setStatus('reconnecting');
    // changes on both sides during the outage are not delivered
    damageBrick(r.hw, r.hw.bricks[0], 3);
    damageBrick(r.hw, r.hw.bricks[1], 3);
    damageBrick(r.gw, r.gw.bricks[10], 3);
    r.frame();
    r.frame();
    expect(snap(r.gw)).not.toBe(snap(r.hw));
    r.lb.a.setStatus('connected');
    r.lb.b.setStatus('connected');
    for (let i = 0; i < 8; i++) r.frame();
    expect(snap(r.gw)).toBe(snap(r.hw));
    // the guest's own outage hit survived the resync
    expect(r.hw.bricks.some((b) => b.id === 10)).toBe(false);
  });
});

function drive(world: World, bot: ReturnType<typeof createBot>, n = 2): void {
  for (let i = 0; i < n; i++) if (world.status === 'serve' || world.status === 'playing') step(world, bot.act(world, SIM_DT), SIM_DT);
}

describe('bot partner', () => {
  const runBot = (levelIndex: number, skill: BotSkill, budgetSec: number): { cleared: boolean; sec: number; same: boolean; botScore: number; hostScore: number } => {
    const level = CAMPAIGN[levelIndex];
    let t = 0;
    const clock = (): number => t;
    const choice = { kind: 'campaign' as const, level: levelIndex + 1 };
    const hw = coopWorld(choice, 1, { seed: 5 });
    const bp = new BotPartner({ makeWorld: (w, c) => coopWorld(choice, w, { seed: 6, ...(c ?? {}) }), seed: 9, skill, clock });
    let cleared = false;
    const hs = new CoopSession({ role: 'host', link: bp.link, world: hw, clock, hooks: { cleared: () => (cleared = true) } });
    const bot = createBot(skill, 4);
    expect(level.rows.length).toBeGreaterThan(0);
    while (!cleared && t < budgetSec * 1000 && hs.outcome === 'playing') {
      t += 1000 / 60;
      drive(hw, bot);
      bp.update(1 / 60, true);
      hs.frame(drainEvents(hw));
    }
    for (let i = 0; i < 6; i++) {
      t += 16;
      bp.update(1 / 60, true);
      hs.frame(drainEvents(hw));
    }
    return { cleared, sec: t / 1000, same: snap(bp.world) === snap(hw) || bp.session.outcome === 'cleared', botScore: bp.world.score, hostScore: hw.score };
  };

  it('plays a full campaign level to clear through the real sync path', () => {
    const r = runBot(0, 'pro', 400);
    expect(r.botScore).toBeGreaterThan(0);
    expect(r.hostScore).toBeGreaterThan(0);
    expect(r.cleared).toBe(true);
    expect(r.same).toBe(true);
    expect(r.sec).toBeLessThan(400);
  }, 30_000);

  it('clears a harder level with a bot on each side', () => {
    const r = runBot(2, 'pro', 600);
    expect(r.cleared).toBe(true);
  }, 60_000);
});
