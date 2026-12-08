import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEAD_LINK_MS,
  NetError,
  PEER_PREFIX,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  RECONNECT_RETRY_MS,
  RECONNECT_WINDOW_MS,
  codeFromHash,
  createMemoryCoop,
  createMemoryPair,
  describeNetError,
  normalizeCode,
  peerIdFor,
  shareLink,
  type CoopMessage,
  type CoopPartner,
} from '../src/net';

const flushMicrotasks = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

const tickReal = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('roomCode & NetError', () => {
  it('uses shatter- prefix and normalizes codes & share links', () => {
    expect(PEER_PREFIX).toBe('shatter-');
    expect(peerIdFor('ABC234')).toBe('shatter-ABC234');
    expect(normalizeCode(' ab-c2 34 ')).toBe('ABC234');
    expect(normalizeCode('AB01IO')).toBeNull();
    expect(shareLink('ABC234', { origin: 'https://example.com', pathname: '/shatter/', search: '' })).toBe(
      'https://example.com/shatter/#join=ABC234',
    );
    expect(codeFromHash('#join=abc234')).toBe('ABC234');
    expect(codeFromHash('https://example.com/#join=abc-234')).toBe('ABC234');
    expect(codeFromHash('#other=123')).toBeNull();
  });

  it('produces friendly error messages for all kinds', () => {
    for (const kind of ['unknown-code', 'unreachable', 'failed', 'rejected', 'version'] as const) {
      expect(describeNetError(kind).length).toBeGreaterThan(10);
    }
  });
});

describe('coop-net (memory pair)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes handshake and reports partner on both sides', async () => {
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    expect(host.status).toBe('waiting');
    expect(host.partner).toBeNull();

    const hostPartners: (CoopPartner | null)[] = [];
    host.onPartner = (p) => hostPartners.push(p);

    const guest = await hub.join(host.code, 'Bob');
    await tickReal();

    expect(host.status).toBe('connected');
    expect(guest.status).toBe('connected');
    expect(host.partner).toEqual({ name: 'Bob', status: 'connected' });
    expect(guest.partner).toEqual({ name: 'Alice', status: 'connected' });
    expect(hostPartners).toEqual([{ name: 'Bob', status: 'connected' }]);

    await expect(hub.join(host.code, 'Charlie')).rejects.toThrow(NetError);
    await expect(hub.join('ZZZZZ2', 'Charlie')).rejects.toMatchObject({ kind: 'unknown-code' });

    guest.close();
    host.close();
    await tickReal();
  });

  it('rejects mismatched PROTOCOL_VERSION with a clear error', async () => {
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');

    let caught: unknown;
    try {
      await hub.join(host.code, 'Bob', { protocolVersion: PROTOCOL_VERSION + 1 });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(NetError);
    expect((caught as NetError).kind).toBe('version');
    expect((caught as NetError).message).toMatch(/different version/i);
    expect(host.status).toBe('waiting');
    expect(host.partner).toBeNull();

    host.close();
    await tickReal();
  });

  it('delivers bidirectional opaque JSON messages including chunked payloads', async () => {
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    const guest = await hub.join(host.code, 'Bob');

    const toHost: CoopMessage[] = [];
    const toGuest: CoopMessage[] = [];
    host.onMessage = (m) => toHost.push(m);
    guest.onMessage = (m) => toGuest.push(m);

    guest.send({ t: 'hit', id: 12, dmg: 2, cause: 'ball' });
    host.send({ t: 'bricks', changes: [{ id: 12, gone: true }], blasts: [], regens: [] });

    const huge = { t: 'snapshot', cells: Array.from({ length: 3000 }, (_, i) => [i, 'brick']) };
    expect(JSON.stringify(huge).length).toBeGreaterThan(20_000);
    host.send(huge);

    await tickReal();

    expect(toHost).toEqual([{ t: 'hit', id: 12, dmg: 2, cause: 'ball' }]);
    expect(toGuest).toEqual([{ t: 'bricks', changes: [{ id: 12, gone: true }], blasts: [], regens: [] }, huge]);

    guest.close();
    host.close();
    await tickReal();
  });

  it('measures and smooths RTT via 1 s ping/pong', async () => {
    vi.useFakeTimers();
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    const joinP = hub.join(host.code, 'Bob');
    await flushMicrotasks();
    const guest = await joinP;

    expect(host.rtt).toBeUndefined();
    expect(guest.rtt).toBeUndefined();

    // Advance one 1 s ping interval and flush ping -> pong microtasks.
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    await flushMicrotasks();

    expect(host.rtt).toBeTypeOf('number');
    expect(guest.rtt).toBeTypeOf('number');
    expect(host.rtt!).toBeGreaterThanOrEqual(0);
    expect(guest.rtt!).toBeGreaterThanOrEqual(0);

    // Verify EWMA smoothing by advancing system time while a ping is in flight, or checking multiple rounds.
    // Round 1 gave host.rtt === 0. Next, simulate 40 ms delay before pong returns:
    const prevRtt = host.rtt!;
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    await flushMicrotasks();
    expect(host.rtt).toBe(Math.round(prevRtt * 0.5 + 0 * 0.5));

    guest.close();
    host.close();
    await vi.advanceTimersByTimeAsync(300);
  });

  it('smooths RTT across varying latencies using raw memory pair + GuestCoopCore/HostCoopCore', async () => {
    vi.useFakeTimers();
    const { HostCoopCore, GuestCoopCore } = await import('../src/net/coop');
    const [rawH, rawG] = createMemoryPair();
    // Wrap rawG to delay outgoing pongs by 40 ms on the first ping, then 100 ms on the second ping.
    let delayMs = 40;
    const delayedG = {
      onMessage: null as ((d: unknown) => void) | null,
      onClose: null as (() => void) | null,
      onError: null as ((e: unknown) => void) | null,
      send(data: unknown) {
        const msg = data as { t?: string };
        if (msg?.t === '__pong') {
          setTimeout(() => rawG.send(data), delayMs);
        } else {
          rawG.send(data);
        }
      },
      close: () => rawG.close(),
    };
    rawG.onMessage = (d) => delayedG.onMessage?.(d);
    rawG.onClose = () => delayedG.onClose?.();
    rawG.onError = (e) => delayedG.onError?.(e);

    const host = new HostCoopCore('ABCDEF', 'Host', {}, () => undefined);
    host.accept(rawH);
    const joinP = GuestCoopCore.connect('ABCDEF', 'Guest', async () => ({ transport: delayedG, destroy: () => undefined }));
    await flushMicrotasks();
    const guest = await joinP;

    // 1st ping at t=1000 -> pong arrives at t=1040 -> rtt = 40
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 50);
    await flushMicrotasks();
    expect(host.rtt).toBe(40);

    // 2nd ping at t=2000 -> pong delayed 100 ms -> smoothed round(40*0.5 + 100*0.5) = 70
    delayMs = 100;
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 110);
    await flushMicrotasks();
    expect(host.rtt).toBe(70);

    guest.close();
    host.close();
    await vi.advanceTimersByTimeAsync(300);
  });

  it('transitions directly to lost on clean close without entering reconnecting', async () => {
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    const guest = await hub.join(host.code, 'Bob');

    const hostPartners: (CoopPartner | null)[] = [];
    host.onPartner = (p) => hostPartners.push(p);

    guest.close();
    await tickReal();
    expect(host.status).toBe('lost');
    expect(hostPartners).toEqual([{ name: 'Bob', status: 'lost' }]);

    host.close();
    await tickReal();
  });

  it('detects dead link after 8 s without messages and expires to lost after 60 s', async () => {
    vi.useFakeTimers();
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    const joinP = hub.join(host.code, 'Bob');
    await flushMicrotasks();
    const guest = await joinP;

    const hostEvents: (CoopPartner | null)[] = [];
    const guestEvents: (CoopPartner | null)[] = [];
    host.onPartner = (p) => hostEvents.push(p);
    guest.onPartner = (p) => guestEvents.push(p);

    // Silence the link completely.
    hub.setBlackout(host.code, true);

    // Just before 8 s, both links are still considered connected.
    await vi.advanceTimersByTimeAsync(DEAD_LINK_MS - 1_000);
    await flushMicrotasks();
    expect(host.status).toBe('connected');
    expect(guest.status).toBe('connected');

    // Past 8 s, dead-link detection triggers reconnecting on both sides.
    await vi.advanceTimersByTimeAsync(2_000);
    await flushMicrotasks();
    expect(host.status).toBe('reconnecting');
    expect(guest.status).toBe('reconnecting');
    expect(hostEvents).toContainEqual({ name: 'Bob', status: 'reconnecting' });
    expect(guestEvents).toContainEqual({ name: 'Alice', status: 'reconnecting' });

    // Remaining disconnected through the 60 s reconnect window transitions both to lost.
    await vi.advanceTimersByTimeAsync(RECONNECT_WINDOW_MS + 1_000);
    await flushMicrotasks();
    expect(host.status).toBe('lost');
    expect(guest.status).toBe('lost');
    expect(hostEvents).toContainEqual({ name: 'Bob', status: 'lost' });
    expect(guestEvents).toContainEqual({ name: 'Alice', status: 'lost' });

    host.close();
    await vi.advanceTimersByTimeAsync(300);
  });

  it('reconnects guest within the 60 s window and resumes messaging', async () => {
    vi.useFakeTimers();
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    const joinP = hub.join(host.code, 'Bob');
    await flushMicrotasks();
    const guest = await joinP;

    const hostStatuses: string[] = [];
    const guestStatuses: string[] = [];
    host.onPartner = (p) => {
      if (p) hostStatuses.push(p.status);
    };
    guest.onPartner = (p) => {
      if (p) guestStatuses.push(p.status);
    };

    const guestRx: CoopMessage[] = [];
    const hostRx: CoopMessage[] = [];
    guest.onMessage = (m) => guestRx.push(m);
    host.onMessage = (m) => hostRx.push(m);

    // Abrupt transport drop (without bye/closed).
    hub.dropLink(host.code);
    await flushMicrotasks();

    expect(host.status).toBe('reconnecting');
    expect(guest.status).toBe('reconnecting');

    // Advance past the retry delay (well inside the 60 s window).
    await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS + 100);
    await flushMicrotasks(8);

    expect(host.status).toBe('connected');
    expect(guest.status).toBe('connected');
    expect(hostStatuses).toEqual(['reconnecting', 'connected']);
    expect(guestStatuses).toEqual(['reconnecting', 'connected']);

    host.send({ t: 'sync', ok: 1 });
    guest.send({ t: 'ready', ok: 2 });
    await flushMicrotasks();

    expect(guestRx).toEqual([{ t: 'sync', ok: 1 }]);
    expect(hostRx).toEqual([{ t: 'ready', ok: 2 }]);

    guest.close();
    host.close();
    await vi.advanceTimersByTimeAsync(300);
  });

  it('delivers start message for campaign and endless choices', async () => {
    const hub = createMemoryCoop();
    const host = await hub.host('Alice');
    const guest = await hub.join(host.code, 'Bob');

    const received: CoopMessage[] = [];
    guest.onMessage = (m) => received.push(m);

    host.send({ t: 'start', choice: { kind: 'campaign', level: 4 } });
    host.send({ t: 'start', choice: { kind: 'endless', seed: 987654321 } });
    await tickReal();

    expect(received).toEqual([
      { t: 'start', choice: { kind: 'campaign', level: 4 } },
      { t: 'start', choice: { kind: 'endless', seed: 987654321 } },
    ]);

    // Sanity check raw memory pair stays independent of coop framing.
    const [a, b] = createMemoryPair();
    const rawGot: unknown[] = [];
    b.onMessage = (d) => rawGot.push(d);
    a.send({ t: 'ping' });
    await tickReal();
    expect(rawGot).toEqual([{ t: 'ping' }]);

    guest.close();
    host.close();
    await tickReal();
  });
});
