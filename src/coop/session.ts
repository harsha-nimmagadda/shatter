import {
  BrickTracker, applyMovers, brickTemplates, countingIds, exportBricks, exportMovers, fieldClear, hitOf, importBricks, localCountingBreaks,
  reviveWorld, stateOf, winIfClear, type Brick, type BrickChange, type GameEvent, type World,
} from '../engine';
import type { CoopLink, CoopMessage, PartnerStatus } from '../net';
import type { CoopChoice } from '../ui/lobby';
import { GHOST_DELAY_MS, GhostBuffer, type GhostPose } from './ghost';
import { parseCoopMsg, r1, type CoopMsg } from './protocol';

export const REVIVE_BREAKS = 12;
export const GHOST_MS = 50;
export const MOVERS_MS = 200;
const MAX_BUFFERED = 2000;

export type CoopOutcome = 'playing' | 'cleared' | 'lost';

export interface CoopHooks {
  /** The shared field was cleared (both players see the result). */
  cleared?(): void;
  /** Both players are out (or you are out and your partner is gone). */
  lost?(): void;
  /** Host started endless wave n (guest side). */
  wave?(n: number): void;
  /** Host picked the next game from the result card (guest side). */
  again?(choice: CoopChoice): void;
  pause?(): void;
  resume?(): void;
  /** You were revived (fresh serve with one life). */
  revived?(): void;
  /** Link state changed (reconnecting banner, solo continue). */
  link?(status: PartnerStatus | 'solo'): void;
}

export interface CoopSessionOpts {
  role: 'host' | 'guest';
  link: CoopLink;
  world: World;
  partnerName?: string;
  hooks?: CoopHooks;
  /** Milliseconds clock (default performance.now); tests inject a fake one. */
  clock?: () => number;
}

/**
 * One player's side of a co-op game. Each device simulates its own World; this class keeps the shared brick field
 * in sync (host authoritative), exchanges ghost poses, and runs revive / out / lost / cleared. All messages go
 * through the CoopLink, so the bot partner exercises exactly the code real players use.
 */
export class CoopSession {
  readonly role: 'host' | 'guest';
  readonly link: CoopLink;
  world: World;
  outcome: CoopOutcome = 'playing';
  partnerName: string;
  partnerLives = 3;
  partnerScore = 0;
  partnerOut = false;
  /** Bricks the partner has broken toward reviving me (while I am out). */
  partnerBreaks = 0;
  /** The partner left for good: this player carries on alone. */
  partnerGone = false;
  reconnecting = false;
  meOut = false;
  /** Counting bricks broken since the partner went out. */
  breaks = 0;
  hooks: CoopHooks;
  private readonly clock: () => number;
  private templates: Map<number, Brick> = new Map();
  private counting: Set<number> = new Set();
  private readonly tracker = new BrickTracker();
  private readonly ghostBuf = new GhostBuffer();
  private outbox: BrickChange[] = [];
  private seq = 0;
  private epoch = 0;
  private lastSeqIn = -1;
  private lastGhost = -Infinity;
  private lastMovers = -Infinity;
  private disposed = false;
  private finalSent = false;

  constructor(o: CoopSessionOpts) {
    this.role = o.role;
    this.link = o.link;
    this.world = o.world;
    this.partnerName = o.partnerName ?? o.link.partner?.name ?? 'Partner';
    this.hooks = o.hooks ?? {};
    this.clock = o.clock ?? (() => performance.now());
    this.bind();
    this.setWorld(o.world);
  }

  /** Rebinds to a new World (next wave / new level): resets all per-level sync state, keeps the link. */
  setWorld(world: World): void {
    this.world = world;
    this.epoch++;
    this.templates = brickTemplates(world);
    this.counting = countingIds(this.templates);
    this.tracker.reset(world);
    this.outbox = [];
    this.seq = 0;
    this.lastSeqIn = -1;
    this.outcome = 'playing';
    this.meOut = false;
    this.partnerOut = false;
    this.breaks = 0;
    this.finalSent = false;
    this.ghostBuf.clear();
  }

  private bind(): void {
    this.link.onMessage = (m) => this.receive(m);
    this.link.onPartner = (p) => {
      if (!p) return;
      this.partnerName = p.name || this.partnerName;
      this.onLinkState(p.status);
    };
  }

  /** True while messages can actually go out. */
  get linked(): boolean {
    return !this.partnerGone && !this.reconnecting && this.link.partner?.status === 'connected';
  }

  /** The partner's ghost pose to draw now (null when hidden, gone or nothing received yet). */
  ghost(): GhostPose | null {
    if (this.partnerGone || this.reconnecting) return null;
    const p = this.ghostBuf.sample(this.clock() - GHOST_DELAY_MS);
    return p && p.v ? p : null;
  }

  teamScore(): number {
    return this.world.score + this.partnerScore;
  }

  private send(msg: CoopMsg | CoopMessage): void {
    if (this.disposed) return;
    this.link.send(msg as CoopMessage);
  }

  // ---- per frame ----

  /** Call once per rendered frame after the fixed steps ran, with the events they produced. */
  frame(events: readonly GameEvent[]): void {
    if (this.disposed) return;
    const w = this.world;
    // The guest never re-forms regenerating bricks itself: the host re-adds them.
    if (this.role === 'guest' && !this.partnerGone && w.ghosts.length > 0) w.ghosts = [];
    // Revive progress: counting bricks I broke while my partner is out.
    if (this.partnerOut && !this.partnerGone && this.outcome === 'playing' && !this.meOut) {
      this.breaks += localCountingBreaks(events, this.counting);
      if (this.breaks >= REVIVE_BREAKS) {
        this.breaks = 0;
        this.partnerOut = false;
        this.send({ t: 'revive' });
      }
    }
    if (this.outcome === 'playing') {
      if (w.status === 'gameover' && !this.meOut) {
        this.meOut = true;
        this.send({ t: 'out' });
        this.checkLost();
      } else if (w.status !== 'gameover' && this.meOut) this.meOut = false;
    }
    this.collect();
    this.flush();
    this.checkCleared();
    if (this.outcome !== 'playing') return;
    const now = this.clock();
    if (this.linked && now - this.lastGhost >= GHOST_MS) {
      this.lastGhost = now;
      this.sendGhost();
    }
    if (this.role === 'host' && this.linked && now - this.lastMovers >= MOVERS_MS) {
      this.lastMovers = now;
      const list = exportMovers(w);
      if (list.length > 0) this.send({ t: 'movers', ep: this.epoch, list });
    }
  }

  private sendGhost(): void {
    const w = this.world;
    const l = Math.max(0, Math.min(99, w.lives));
    const sc = Math.max(0, Math.round(w.score));
    const rv = this.partnerOut ? Math.min(99, this.breaks) : undefined;
    if (w.status === 'gameover') {
      this.send({ t: 'ghost', v: false, l, sc, ...(rv !== undefined ? { rv } : {}) });
      return;
    }
    this.send({
      t: 'ghost',
      v: true,
      x: r1(w.paddle.x),
      w: r1(w.paddle.w),
      balls: w.balls.slice(0, 8).map((b) => [r1(b.x), r1(b.y)]),
      fx: Object.entries(w.effects).filter(([, s]) => (s ?? 0) > 0).map(([n]) => n),
      l,
      sc,
      ...(rv !== undefined ? { rv } : {}),
    });
  }

  /** Local brick changes since last time go to the outbox (host: authoritative states, guest: hit deltas). */
  private collect(): void {
    const ch = this.tracker.diff(this.world);
    if (ch.length > 0) this.outbox.push(...ch);
  }

  private flush(): void {
    if (this.outbox.length === 0) return;
    if (this.partnerGone) {
      this.outbox = [];
      return;
    }
    if (!this.linked) {
      if (this.role === 'host') this.outbox = []; // the snapshot after a reconnect covers it
      else if (this.outbox.length > MAX_BUFFERED) this.outbox.length = MAX_BUFFERED;
      return;
    }
    const batch = this.outbox;
    this.outbox = [];
    for (let i = 0; i < batch.length; i += 200) {
      const part = batch.slice(i, i + 200);
      this.send(
        this.role === 'host'
          ? { t: 'bricks', ep: this.epoch, seq: ++this.seq, changes: part.map(stateOf) }
          : { t: 'hits', ep: this.epoch, seq: ++this.seq, changes: part.map(hitOf) },
      );
    }
  }

  private checkCleared(): void {
    if (this.outcome !== 'playing') return;
    const solo = this.partnerGone;
    if (this.role === 'host' || solo) {
      if (fieldClear(this.world) || (solo && this.world.status === 'won')) this.finish('cleared', true);
    }
  }

  private checkLost(): void {
    if (this.outcome !== 'playing' || !this.meOut) return;
    if (this.partnerGone || (this.role === 'host' && this.partnerOut)) this.finish('lost', true);
  }

  private finish(outcome: 'cleared' | 'lost', notify: boolean): void {
    if (this.outcome !== 'playing') return;
    this.outcome = outcome;
    if (notify && this.linked) this.send({ t: outcome });
    if (this.linked && !this.finalSent) {
      this.finalSent = true;
      this.send({ t: 'final', score: Math.max(0, Math.round(this.world.score)) });
    }
    if (outcome === 'cleared') this.hooks.cleared?.();
    else this.hooks.lost?.();
  }

  // ---- outgoing control ----

  sendPause(): void {
    this.send({ t: 'pause' });
  }

  sendResume(): void {
    this.send({ t: 'resume' });
  }

  /** Host: start endless wave n on both devices. */
  sendWave(n: number): void {
    this.send({ t: 'wave', n });
  }

  /** Host: the result card's choice. */
  sendAgain(choice: CoopChoice): void {
    this.send({ t: 'again', choice });
  }

  // ---- incoming ----

  private receive(raw: CoopMessage): void {
    if (this.disposed) return;
    const m = parseCoopMsg(raw);
    if (!m) return;
    switch (m.t) {
      case 'hits':
        if (this.role !== 'host' || this.outcome !== 'playing' || m.ep !== this.epoch || m.seq <= this.lastSeqIn) return;
        this.lastSeqIn = m.seq;
        this.collect();
        this.outbox.push(...this.tracker.applyRemote(this.world, m.changes, { templates: this.templates, regen: true }));
        winIfClear(this.world);
        this.flush();
        this.checkCleared();
        return;
      case 'bricks':
        if (this.role !== 'guest' || this.outcome !== 'playing' || m.ep !== this.epoch || m.seq <= this.lastSeqIn) return;
        this.lastSeqIn = m.seq;
        this.collect();
        this.tracker.applyRemote(this.world, m.changes, { templates: this.templates });
        winIfClear(this.world);
        this.flush();
        return;
      case 'movers':
        if (this.role === 'guest' && m.ep === this.epoch) applyMovers(this.world, m.list);
        return;
      case 'snapshot':
        if (this.role !== 'guest' || this.outcome !== 'playing' || m.ep !== this.epoch) return;
        this.collect();
        importBricks(this.world, m.bricks, this.templates);
        this.tracker.reset(this.world);
        this.lastSeqIn = -1;
        winIfClear(this.world);
        this.flush();
        return;
      case 'ghost':
        this.partnerLives = m.l;
        this.partnerScore = m.sc;
        this.partnerBreaks = m.rv ?? 0;
        this.ghostBuf.push(this.clock(), { v: m.v, x: m.x, w: m.w, balls: m.balls, fx: m.fx });
        return;
      case 'out':
        if (this.outcome !== 'playing') return;
        this.partnerOut = true;
        this.partnerLives = 0;
        this.breaks = 0;
        this.checkLost();
        return;
      case 'revive':
        if (this.outcome === 'playing' && reviveWorld(this.world)) {
          this.meOut = false;
          this.partnerBreaks = 0;
          this.hooks.revived?.();
        }
        return;
      case 'cleared':
        if (this.role === 'guest') this.finish('cleared', false);
        return;
      case 'lost':
        if (this.role === 'guest') this.finish('lost', false);
        return;
      case 'pause':
        this.hooks.pause?.();
        return;
      case 'resume':
        this.hooks.resume?.();
        return;
      case 'wave':
        if (this.role === 'guest') this.hooks.wave?.(m.n);
        return;
      case 'again':
        if (this.role === 'guest') this.hooks.again?.(m.choice);
        return;
      case 'final':
        this.partnerScore = m.score;
        return;
    }
  }

  private onLinkState(status: PartnerStatus): void {
    if (this.disposed) return;
    if (status === 'reconnecting') {
      this.reconnecting = true;
      this.hooks.link?.('reconnecting');
    } else if (status === 'lost') {
      this.reconnecting = false;
      this.partnerGone = true;
      this.partnerOut = false;
      this.ghostBuf.clear();
      this.hooks.link?.('solo');
      this.checkLost();
      this.checkCleared();
    } else if (status === 'connected' && this.reconnecting) {
      this.reconnecting = false;
      this.hooks.link?.('connected');
      if (this.role === 'host') this.send({ t: 'snapshot', ep: this.epoch, bricks: exportBricks(this.world) });
      else this.flush(); // hits made during the outage go out now
      if (this.meOut) this.send({ t: 'out' });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.link.onMessage = null;
    this.link.onPartner = null;
  }
}
