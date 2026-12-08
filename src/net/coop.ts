import { NetError, describeNetError } from './errors';
import { connectToHost, createHostRoom } from './peer';
import { generateCode, normalizeCode } from './roomCode';
import { createMemoryPair, type Transport } from './transport';

export const PROTOCOL_VERSION = 1;
export const MAX_NAME_LENGTH = 20;
export const PING_INTERVAL_MS = 1_000;
export const DEAD_LINK_MS = 8_000;
export const RECONNECT_WINDOW_MS = 60_000;
export const RECONNECT_RETRY_MS = 1_500;
const HELLO_TIMEOUT_MS = 8_000;
const JOIN_TIMEOUT_MS = 12_000;
const CLOSE_DELAY_MS = 250;

/** Opaque JSON message exchanged between co-op partners (`{t: string, ...}`). */
export interface CoopMessage {
  t: string;
  [key: string]: unknown;
}

export type PartnerStatus = 'connected' | 'reconnecting' | 'lost';
export type CoopStatus = 'waiting' | PartnerStatus;

export interface CoopPartner {
  name: string;
  status: PartnerStatus;
}

/** Symmetric 2-player real-time channel exposed to the lobby and game. */
export interface CoopLink {
  readonly code: string;
  readonly rtt: number | undefined;
  readonly status: CoopStatus;
  readonly partner: CoopPartner | null;
  onPartner: ((partner: CoopPartner | null) => void) | null;
  onMessage: ((msg: CoopMessage) => void) | null;
  send(msg: CoopMessage): void;
  close(): void;
}

export type HostLink = CoopLink;
export type GuestLink = CoopLink;

export interface CoopOptions {
  /** Ping interval in ms (default 1000). */
  pingMs?: number;
  /** Dead-link timeout in ms (default 8000). */
  deadLinkMs?: number;
  /** Guest reconnect window in ms (default 60000). */
  reconnectWindowMs?: number;
  /** Delay between guest reconnect attempts in ms (default 1500). */
  reconnectRetryMs?: number;
  /** Initial hello timeout on host in ms (default 8000). */
  helloTimeoutMs?: number;
  /** Initial join handshake timeout on guest in ms (default 12000). */
  joinTimeoutMs?: number;
  /** Override protocol version (intended for tests). */
  protocolVersion?: number;
}

interface ResolvedOpts {
  pingMs: number;
  deadLinkMs: number;
  reconnectWindowMs: number;
  reconnectRetryMs: number;
  helloTimeoutMs: number;
  joinTimeoutMs: number;
  protocolVersion: number;
}

function resolveOpts(opts: CoopOptions = {}): ResolvedOpts {
  return {
    pingMs: opts.pingMs ?? PING_INTERVAL_MS,
    deadLinkMs: opts.deadLinkMs ?? DEAD_LINK_MS,
    reconnectWindowMs: opts.reconnectWindowMs ?? RECONNECT_WINDOW_MS,
    reconnectRetryMs: opts.reconnectRetryMs ?? RECONNECT_RETRY_MS,
    helloTimeoutMs: opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
    joinTimeoutMs: opts.joinTimeoutMs ?? JOIN_TIMEOUT_MS,
    protocolVersion: opts.protocolVersion ?? PROTOCOL_VERSION,
  };
}

type WireCtrl =
  | { t: '__hello'; v: number; name: string; token: string }
  | { t: '__welcome'; v: number; name: string }
  | { t: '__reject'; kind: 'version' | 'rejected'; reason: string }
  | { t: '__ping'; ts: number }
  | { t: '__pong'; ts: number }
  | { t: '__bye' }
  | { t: '__closed'; reason: string };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

export function sanitizeName(x: unknown, fallback: string): string {
  if (typeof x !== 'string') return fallback;
  const s = x.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH).trim();
  return s || fallback;
}

function safeSend(t: Transport | null, msg: unknown): void {
  try {
    t?.send(msg);
  } catch {
    /* closing; close handler handles teardown */
  }
}

function smoothRtt(prev: number | undefined, sample: number): number {
  const s = Math.max(0, Math.round(sample));
  return prev === undefined ? s : Math.round(prev * 0.5 + s * 0.5);
}

function parseCtrl(raw: unknown): WireCtrl | null {
  if (!isObj(raw) || typeof raw.t !== 'string') return null;
  switch (raw.t) {
    case '__hello':
      if (!Number.isInteger(raw.v) || typeof raw.token !== 'string' || !raw.token) return null;
      return { t: '__hello', v: raw.v as number, name: sanitizeName(raw.name, 'Partner'), token: raw.token.slice(0, 64) };
    case '__welcome':
      if (!Number.isInteger(raw.v)) return null;
      return { t: '__welcome', v: raw.v as number, name: sanitizeName(raw.name, 'Host') };
    case '__reject':
      return {
        t: '__reject',
        kind: raw.kind === 'version' ? 'version' : 'rejected',
        reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : describeNetError('rejected'),
      };
    case '__ping':
    case '__pong':
      return typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? { t: raw.t, ts: raw.ts } : null;
    case '__bye':
      return { t: '__bye' };
    case '__closed':
      return {
        t: '__closed',
        reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : 'The host closed the game.',
      };
    default:
      return null;
  }
}

function parseGameMsg(raw: unknown): CoopMessage | null {
  if (!isObj(raw) || typeof raw.t !== 'string' || raw.t.startsWith('__')) return null;
  return raw as CoopMessage;
}

function randomToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// ---------------------------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------------------------

export class HostCoopCore implements HostLink {
  readonly code: string;
  onPartner: ((partner: CoopPartner | null) => void) | null = null;
  onMessage: ((msg: CoopMessage) => void) | null = null;

  private readonly hostName: string;
  private readonly opts: ResolvedOpts;
  private _rtt: number | undefined = undefined;
  private _status: CoopStatus = 'waiting';
  private guestName: string | null = null;
  private guestToken: string | null = null;
  private transport: Transport | null = null;
  private pending = new Set<Transport>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRx = 0;
  private lastTimer = Date.now();
  private closed = false;

  constructor(
    code: string,
    hostName: string,
    opts: CoopOptions,
    private readonly destroyRoom: () => void,
  ) {
    this.code = code;
    this.hostName = sanitizeName(hostName, 'Host');
    this.opts = resolveOpts(opts);
  }

  get rtt(): number | undefined {
    return this._rtt;
  }

  get status(): CoopStatus {
    return this._status;
  }

  get partner(): CoopPartner | null {
    if (this.guestName === null || this._status === 'waiting') return null;
    return { name: this.guestName, status: this._status };
  }

  /** Accept a new incoming guest transport (PeerJS or in-memory). */
  accept(t: Transport): void {
    if (this.closed) {
      t.close();
      return;
    }
    this.pending.add(t);
    const timeout = setTimeout(() => {
      if (this.pending.delete(t)) t.close();
    }, this.opts.helloTimeoutMs);
    t.onMessage = (raw) => {
      if (this.pending.has(t)) {
        const ctrl = parseCtrl(raw);
        if (!ctrl || ctrl.t !== '__hello') return;
        clearTimeout(timeout);
        this.pending.delete(t);
        this.handleHello(t, ctrl);
        return;
      }
      if (t === this.transport) this.handleWire(raw);
    };
    t.onClose = () => {
      clearTimeout(timeout);
      if (this.pending.delete(t)) return;
      if (t === this.transport) this.beginReconnect();
    };
  }

  private reject(t: Transport, kind: 'version' | 'rejected', reason: string): void {
    safeSend(t, { t: '__reject', kind, reason } satisfies WireCtrl);
    t.onMessage = null;
    t.onClose = null;
    setTimeout(() => t.close(), CLOSE_DELAY_MS);
  }

  private handleHello(t: Transport, msg: Extract<WireCtrl, { t: '__hello' }>): void {
    if (this.closed) {
      t.close();
      return;
    }
    if (msg.v !== this.opts.protocolVersion) {
      this.reject(t, 'version', describeNetError('version'));
      return;
    }
    if (this._status === 'lost') {
      this.reject(t, 'rejected', 'This room is closed.');
      return;
    }
    if (this.guestToken !== null && msg.token !== this.guestToken) {
      this.reject(t, 'rejected', 'This room is already full.');
      return;
    }
    // Same token reconnecting while old transport was still lingering: replace old transport cleanly.
    if (this.transport && this.transport !== t) {
      const old = this.transport;
      old.onMessage = null;
      old.onClose = null;
      old.close();
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.guestToken = msg.token;
    this.guestName = sanitizeName(msg.name, 'Partner');
    this.transport = t;
    this.lastRx = Date.now();
    this._status = 'connected';
    safeSend(t, { t: '__welcome', v: this.opts.protocolVersion, name: this.hostName } satisfies WireCtrl);
    this.startPingLoop();
    this.onPartner?.({ name: this.guestName, status: 'connected' });
  }

  private handleWire(raw: unknown): void {
    if (this.closed) return;
    this.lastRx = Date.now();
    const ctrl = parseCtrl(raw);
    if (ctrl) {
      switch (ctrl.t) {
        case '__ping':
          safeSend(this.transport, { t: '__pong', ts: ctrl.ts } satisfies WireCtrl);
          return;
        case '__pong':
          this._rtt = smoothRtt(this._rtt, Date.now() - ctrl.ts);
          return;
        case '__bye':
          this.markLost(true);
          return;
        default:
          return;
      }
    }
    const gameMsg = parseGameMsg(raw);
    if (gameMsg) this.onMessage?.(gameMsg);
  }

  private startPingLoop(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.lastTimer = Date.now();
    this.pingTimer = setInterval(() => this.tick(), this.opts.pingMs);
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private tick(): void {
    if (this.closed || this._status !== 'connected' || !this.transport) return;
    const now = Date.now();
    // Guard against suspended browser tabs triggering a false timeout on wake.
    if (now - this.lastTimer > Math.max(30_000, this.opts.deadLinkMs * 3)) this.lastRx = now;
    this.lastTimer = now;
    if (now - this.lastRx > this.opts.deadLinkMs) {
      this.beginReconnect();
      return;
    }
    safeSend(this.transport, { t: '__ping', ts: now } satisfies WireCtrl);
  }

  private beginReconnect(): void {
    if (this.closed || this._status !== 'connected') return;
    this.stopPingLoop();
    if (this.transport) {
      const old = this.transport;
      this.transport = null;
      old.onMessage = null;
      old.onClose = null;
      old.close();
    }
    this._status = 'reconnecting';
    this.onPartner?.({ name: this.guestName!, status: 'reconnecting' });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closed && this._status === 'reconnecting') this.markLost(false);
    }, this.opts.reconnectWindowMs);
  }

  private markLost(cleanBye: boolean): void {
    if (this.closed || this._status === 'lost') return;
    this.stopPingLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.transport) {
      const old = this.transport;
      this.transport = null;
      old.onMessage = null;
      old.onClose = null;
      if (cleanBye) old.close();
      else setTimeout(() => old.close(), CLOSE_DELAY_MS);
    }
    this._status = 'lost';
    if (this.guestName !== null) {
      this.onPartner?.({ name: this.guestName, status: 'lost' });
    }
  }

  send(msg: CoopMessage): void {
    if (this.closed || this._status !== 'connected' || !this.transport) return;
    if (!isObj(msg) || typeof msg.t !== 'string' || msg.t.startsWith('__')) return;
    safeSend(this.transport, msg);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPingLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const t of this.pending) {
      t.onMessage = null;
      t.onClose = null;
      t.close();
    }
    this.pending.clear();
    const active = this.transport;
    this.transport = null;
    if (active) {
      safeSend(active, { t: '__closed', reason: 'The host closed the game.' } satisfies WireCtrl);
      active.onMessage = null;
      active.onClose = null;
      setTimeout(() => {
        active.close();
        this.destroyRoom();
      }, CLOSE_DELAY_MS);
    } else {
      this.destroyRoom();
    }
    if (this.guestName !== null) this._status = 'lost';
  }
}

// ---------------------------------------------------------------------------------------------
// Guest
// ---------------------------------------------------------------------------------------------

export interface DialedLink {
  transport: Transport;
  destroy(): void;
}

export type GuestDialer = () => Promise<DialedLink>;

export class GuestCoopCore implements GuestLink {
  readonly code: string;
  onPartner: ((partner: CoopPartner | null) => void) | null = null;
  onMessage: ((msg: CoopMessage) => void) | null = null;

  private readonly guestName: string;
  private readonly token: string;
  private readonly opts: ResolvedOpts;
  private _rtt: number | undefined = undefined;
  private _status: CoopStatus = 'connected';
  private hostName = 'Host';
  private conn: DialedLink | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDeadline = 0;
  private lastRx = Date.now();
  private lastTimer = Date.now();
  private closed = false;

  private constructor(
    code: string,
    guestName: string,
    token: string,
    opts: ResolvedOpts,
    private readonly dial: GuestDialer,
  ) {
    this.code = code;
    this.guestName = sanitizeName(guestName, 'Guest');
    this.token = token;
    this.opts = opts;
  }

  get rtt(): number | undefined {
    return this._rtt;
  }

  get status(): CoopStatus {
    return this._status;
  }

  get partner(): CoopPartner | null {
    return { name: this.hostName, status: this._status as PartnerStatus };
  }

  private static handshake(
    link: DialedLink,
    name: string,
    token: string,
    opts: ResolvedOpts,
    timeoutMs: number,
  ): Promise<{ hostName: string }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const t = link.transport;
      const fail = (err: NetError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        t.onMessage = null;
        t.onClose = null;
        t.close();
        link.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new NetError('failed')), timeoutMs);
      t.onClose = () => fail(new NetError('failed'));
      t.onMessage = (raw) => {
        const ctrl = parseCtrl(raw);
        if (!ctrl) return;
        if (ctrl.t === '__reject') {
          fail(new NetError(ctrl.kind, ctrl.reason));
          return;
        }
        if (ctrl.t === '__closed') {
          fail(new NetError('rejected', ctrl.reason));
          return;
        }
        if (ctrl.t === '__welcome') {
          if (ctrl.v !== opts.protocolVersion) {
            fail(new NetError('version'));
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ hostName: ctrl.name });
        }
      };
      safeSend(t, { t: '__hello', v: opts.protocolVersion, name, token } satisfies WireCtrl);
    });
  }

  /** Connect to a host and perform the initial hello/welcome handshake. */
  static async connect(
    code: string,
    name: string,
    dial: GuestDialer,
    optsInput: CoopOptions = {},
  ): Promise<GuestCoopCore> {
    const opts = resolveOpts(optsInput);
    const token = randomToken();
    const guestName = sanitizeName(name, 'Guest');
    const link = await dial();
    let welcome: { hostName: string };
    try {
      welcome = await GuestCoopCore.handshake(link, guestName, token, opts, opts.joinTimeoutMs);
    } catch (e) {
      throw e instanceof NetError ? e : new NetError('failed');
    }
    const core = new GuestCoopCore(code, guestName, token, opts, dial);
    core.hostName = welcome.hostName;
    core.attach(link);
    return core;
  }

  private attach(link: DialedLink): void {
    this.conn = link;
    this.lastRx = Date.now();
    this._status = 'connected';
    link.transport.onMessage = (raw) => this.handleWire(raw);
    link.transport.onClose = () => this.beginReconnect();
    this.startPingLoop();
  }

  private handleWire(raw: unknown): void {
    if (this.closed) return;
    this.lastRx = Date.now();
    const ctrl = parseCtrl(raw);
    if (ctrl) {
      switch (ctrl.t) {
        case '__ping':
          if (this.conn) safeSend(this.conn.transport, { t: '__pong', ts: ctrl.ts } satisfies WireCtrl);
          return;
        case '__pong':
          this._rtt = smoothRtt(this._rtt, Date.now() - ctrl.ts);
          return;
        case '__closed':
          this.markLost();
          return;
        default:
          return;
      }
    }
    const gameMsg = parseGameMsg(raw);
    if (gameMsg) this.onMessage?.(gameMsg);
  }

  private startPingLoop(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.lastTimer = Date.now();
    this.pingTimer = setInterval(() => this.tick(), this.opts.pingMs);
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private tick(): void {
    if (this.closed || this._status !== 'connected' || !this.conn) return;
    const now = Date.now();
    if (now - this.lastTimer > Math.max(30_000, this.opts.deadLinkMs * 3)) this.lastRx = now;
    this.lastTimer = now;
    if (now - this.lastRx > this.opts.deadLinkMs) {
      this.beginReconnect();
      return;
    }
    safeSend(this.conn.transport, { t: '__ping', ts: now } satisfies WireCtrl);
  }

  private dropConn(): void {
    if (!this.conn) return;
    const old = this.conn;
    this.conn = null;
    old.transport.onMessage = null;
    old.transport.onClose = null;
    old.transport.close();
    old.destroy();
  }

  private beginReconnect(): void {
    if (this.closed || this._status !== 'connected') return;
    this.stopPingLoop();
    this.dropConn();
    this._status = 'reconnecting';
    this.reconnectDeadline = Date.now() + this.opts.reconnectWindowMs;
    this.onPartner?.({ name: this.hostName, status: 'reconnecting' });
    this.scheduleRetry(this.opts.reconnectRetryMs);
  }

  private scheduleRetry(delayMs: number): void {
    if (this.closed || this._status !== 'reconnecting') return;
    const remaining = this.reconnectDeadline - Date.now();
    if (remaining <= 0) {
      this.markLost();
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.tryReconnect();
    }, Math.min(delayMs, remaining));
  }

  private async tryReconnect(): Promise<void> {
    if (this.closed || this._status !== 'reconnecting') return;
    const remaining = this.reconnectDeadline - Date.now();
    if (remaining <= 0) {
      this.markLost();
      return;
    }
    try {
      const link = await this.dial();
      if (this.closed || this._status !== 'reconnecting') {
        link.transport.close();
        link.destroy();
        return;
      }
      const timeoutMs = Math.min(this.opts.joinTimeoutMs, Math.max(100, this.reconnectDeadline - Date.now()));
      const welcome = await GuestCoopCore.handshake(link, this.guestName, this.token, this.opts, timeoutMs);
      if (this.closed || this._status !== 'reconnecting') {
        link.transport.close();
        link.destroy();
        return;
      }
      this.hostName = welcome.hostName;
      this.attach(link);
      this.onPartner?.({ name: this.hostName, status: 'connected' });
    } catch (e) {
      if (this.closed || this._status !== 'reconnecting') return;
      if (e instanceof NetError && (e.kind === 'rejected' || e.kind === 'version')) {
        this.markLost();
        return;
      }
      this.scheduleRetry(this.opts.reconnectRetryMs);
    }
  }

  private markLost(): void {
    if (this.closed || this._status === 'lost') return;
    this.stopPingLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.dropConn();
    this._status = 'lost';
    this.onPartner?.({ name: this.hostName, status: 'lost' });
  }

  send(msg: CoopMessage): void {
    if (this.closed || this._status !== 'connected' || !this.conn) return;
    if (!isObj(msg) || typeof msg.t !== 'string' || msg.t.startsWith('__')) return;
    safeSend(this.conn.transport, msg);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPingLoop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const old = this.conn;
    this.conn = null;
    if (old) {
      safeSend(old.transport, { t: '__bye' } satisfies WireCtrl);
      old.transport.onMessage = null;
      old.transport.onClose = null;
      setTimeout(() => {
        old.transport.close();
        old.destroy();
      }, CLOSE_DELAY_MS);
    }
    this._status = 'lost';
  }
}

// ---------------------------------------------------------------------------------------------
// Public entry points (PeerJS + in-memory test pair)
// ---------------------------------------------------------------------------------------------

/** Host a 2-player co-op room over PeerJS and return a HostLink. */
export async function hostCoop(name: string, opts: CoopOptions = {}): Promise<HostLink> {
  let core: HostCoopCore | null = null;
  const room = await createHostRoom((t) => core?.accept(t));
  core = new HostCoopCore(room.code, name, opts, () => room.destroy());
  return core;
}

/** Join a 2-player co-op room by code over PeerJS and return a GuestLink. */
export async function joinCoop(code: string, name: string, opts: CoopOptions = {}): Promise<GuestLink> {
  const norm = normalizeCode(code);
  if (!norm) throw new NetError('unknown-code');
  return GuestCoopCore.connect(norm, name, () => connectToHost(norm), opts);
}

export interface MemoryCoop {
  host(name: string, opts?: CoopOptions): Promise<HostLink>;
  join(code: string, name: string, opts?: CoopOptions): Promise<GuestLink>;
  /** Test helper: abruptly sever the active pipe for `code` without a clean bye/closed message. */
  dropLink(code: string): void;
  /** Test helper: while true, packets on pipes for `code` are silently dropped (simulates dead link). */
  setBlackout(code: string, on: boolean): void;
}

/** In-memory co-op pair/hub for tests using the exact same session state machine over createMemoryPair(). */
export function createMemoryCoop(defaultOpts: CoopOptions = {}): MemoryCoop {
  interface RoomEntry {
    core: HostCoopCore;
    pipes: [Transport, Transport][];
    blackout: boolean;
  }
  const rooms = new Map<string, RoomEntry>();

  function wrapTestPipe(raw: Transport, entry: RoomEntry): Transport {
    const t: Transport = {
      onMessage: null,
      onClose: null,
      onError: null,
      send(data) {
        if (!entry.blackout) raw.send(data);
      },
      close: () => raw.close(),
    };
    raw.onMessage = (d) => {
      if (!entry.blackout) t.onMessage?.(d);
    };
    raw.onClose = () => t.onClose?.();
    raw.onError = (e) => t.onError?.(e);
    return t;
  }

  return {
    async host(name, opts) {
      let code = generateCode();
      while (rooms.has(code)) code = generateCode();
      let entry!: RoomEntry;
      const core = new HostCoopCore(code, name, { ...defaultOpts, ...opts }, () => {
        rooms.delete(code);
      });
      entry = { core, pipes: [], blackout: false };
      rooms.set(code, entry);
      return core;
    },
    async join(code, name, opts) {
      const norm = normalizeCode(code);
      if (!norm || !rooms.has(norm)) throw new NetError('unknown-code');
      const dial: GuestDialer = async () => {
        const entry = rooms.get(norm);
        if (!entry || entry.blackout) throw new NetError('unreachable');
        const [rawHost, rawGuest] = createMemoryPair();
        const hostPipe = wrapTestPipe(rawHost, entry);
        const guestPipe = wrapTestPipe(rawGuest, entry);
        entry.pipes.push([hostPipe, guestPipe]);
        entry.core.accept(hostPipe);
        return { transport: guestPipe, destroy: () => undefined };
      };
      return GuestCoopCore.connect(norm, name, dial, { ...defaultOpts, ...opts });
    },
    dropLink(code) {
      const norm = normalizeCode(code);
      const entry = norm ? rooms.get(norm) : undefined;
      if (!entry) return;
      for (const [h, g] of entry.pipes) {
        h.close();
        g.close();
      }
      entry.pipes = [];
    },
    setBlackout(code, on) {
      const norm = normalizeCode(code);
      const entry = norm ? rooms.get(norm) : undefined;
      if (entry) entry.blackout = on;
    },
  };
}
