import type { CoopLink, CoopMessage, CoopPartner, CoopStatus, PartnerStatus } from '../net';

/** In-process 2-player link for the bot partner and tests: messages are JSON-cloned and delivered on `pump()`. */
class LoopLink implements CoopLink {
  readonly code = 'LOCAL0';
  readonly rtt = 0;
  onPartner: ((partner: CoopPartner | null) => void) | null = null;
  onMessage: ((msg: CoopMessage) => void) | null = null;
  peer!: LoopLink;
  queue: string[] = [];
  closed = false;
  private _status: CoopStatus = 'connected';

  constructor(private readonly partnerName: string) {}

  get status(): CoopStatus {
    return this._status;
  }

  get partner(): CoopPartner | null {
    return this.closed ? null : { name: this.partnerName, status: this._status === 'waiting' ? 'lost' : this._status };
  }

  /** Test / simulation helper: the partner's state changes (reconnecting, connected again, lost). */
  setStatus(status: PartnerStatus): void {
    this._status = status;
    this.onPartner?.({ name: this.partnerName, status });
  }

  send(msg: CoopMessage): void {
    if (this.closed || this._status !== 'connected' || this.peer.closed) return;
    if (typeof msg !== 'object' || msg === null || typeof msg.t !== 'string' || msg.t.startsWith('__')) return;
    this.peer.queue.push(JSON.stringify(msg));
  }

  close(): void {
    this.closed = true;
    this._status = 'lost';
    this.queue = [];
  }
}

export interface LoopbackPair {
  a: CoopLink & { setStatus(status: PartnerStatus): void };
  b: CoopLink & { setStatus(status: PartnerStatus): void };
  /** Delivers everything queued (and what that triggers) in both directions. */
  pump(): void;
}

/** `nameA` is how B calls A and vice versa. */
export function createLoopback(nameA = 'Player', nameB = 'Bot'): LoopbackPair {
  const a = new LoopLink(nameB);
  const b = new LoopLink(nameA);
  a.peer = b;
  b.peer = a;
  const drain = (l: LoopLink): boolean => {
    let any = false;
    while (l.queue.length > 0) {
      const raw = l.queue.shift()!;
      any = true;
      if (!l.closed) l.onMessage?.(JSON.parse(raw) as CoopMessage);
    }
    return any;
  };
  return {
    a,
    b,
    pump() {
      for (let i = 0; i < 20; i++) {
        const x = drain(a);
        const y = drain(b);
        if (!x && !y) return;
      }
    },
  };
}
