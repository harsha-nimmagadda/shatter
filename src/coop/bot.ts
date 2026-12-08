import { drainEvents, step, type World } from '../engine';
import type { CoopLink } from '../net';
import { createBot, type Bot, type BotSkill } from '../sim/bots';
import { SIM_DT } from '../sim/run';
import { createLoopback, type LoopbackPair } from './loopback';
import { CoopSession, type CoopHooks } from './session';

/** The partner side of a co-op game that is not a person on the network: it only needs to be advanced every frame. */
export interface PartnerDriver {
  /** `running` is false while the game is paused or counting down. */
  update(frameDt: number, running: boolean): void;
  dispose(): void;
}

export interface BotPartnerOpts {
  /** Builds the bot's World for a level / wave (own lives and score, carried between endless waves). */
  makeWorld(wave: number, carry?: { lives: number; score: number }): World;
  wave?: number;
  skill?: BotSkill;
  seed?: number;
  clock?: () => number;
  name?: string;
  hostName?: string;
}

/**
 * BotPartner: a second local World steered by the simulator's autopilot, joined to the player through an in-process
 * link. The brick field is shared through exactly the same messages a remote partner would send (CoopSession over a
 * CoopLink), so playing with the bot exercises the real sync code.
 */
export class BotPartner implements PartnerDriver {
  /** The player's end of the in-process link (give it to the player's own CoopSession). */
  readonly link: CoopLink;
  readonly session: CoopSession;
  world: World;
  private readonly pair: LoopbackPair;
  private readonly bot: Bot;
  private acc = 0;

  constructor(o: BotPartnerOpts) {
    this.pair = createLoopback(o.hostName ?? 'You', o.name ?? 'Bot');
    this.link = this.pair.a;
    this.world = o.makeWorld(o.wave ?? 1);
    this.bot = createBot(o.skill ?? 'casual', o.seed ?? 1);
    const hooks: CoopHooks = {
      wave: (n) => {
        this.world = o.makeWorld(n, { lives: Math.max(1, this.world.lives), score: this.world.score });
        this.session.setWorld(this.world);
      },
    };
    this.session = new CoopSession({
      role: 'guest',
      link: this.pair.b,
      world: this.world,
      partnerName: o.hostName ?? 'You',
      hooks,
      ...(o.clock ? { clock: o.clock } : {}),
    });
  }

  update(frameDt: number, running: boolean): void {
    this.pair.pump();
    const w = this.world;
    if (running) {
      this.acc = Math.min(this.acc + Math.max(0, frameDt), 0.25);
      while (this.acc >= SIM_DT) {
        this.acc -= SIM_DT;
        if (w.status === 'serve' || w.status === 'playing') step(w, this.bot.act(w, SIM_DT), SIM_DT);
      }
    }
    this.session.frame(drainEvents(w));
    this.pair.pump();
  }

  dispose(): void {
    this.session.dispose();
    this.pair.a.close();
    this.pair.b.close();
  }
}
