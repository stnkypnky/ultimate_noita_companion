import { describe, expect, it } from 'vitest';
import { pingRelays } from '../src/features/sync/transport.ts';

/** A relay socket stand-in: answers a REQ when alive, swallows everything when its connection is dead. */
function fakeSocket(alive: boolean, readyState = 1) {
  const listeners = new Set<() => void>();
  const ws = {
    readyState,
    sent: [] as string[],
    closed: false,
    reconnected: false,
    onmessage: () => {},
    onclose: null as null | (() => void),
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    send(data: string) {
      ws.sent.push(data);
      if (alive && data.startsWith('["REQ"')) setTimeout(() => [...listeners].forEach((fn) => fn()), 1);
    },
    close() {
      ws.closed = true;
    },
  };
  ws.onclose = () => (ws.reconnected = true);
  return ws;
}

describe('relay ping', () => {
  it('counts live sockets and leaves them be', async () => {
    const a = fakeSocket(true);
    const b = fakeSocket(true);
    expect(await pingRelays([a, b] as unknown as WebSocket[], 200)).toBe(2);
    expect(a.closed || b.closed).toBe(false);
    // No CLOSE: some relays answer it with CLOSED, which Trystero would take as its own subscription failing.
    expect(a.sent.some((m) => m.startsWith('["CLOSE"'))).toBe(false);
    // One reused id, so each ping replaces the last on the relay.
    expect(await pingRelays([a] as unknown as WebSocket[], 200)).toBe(1);
    expect(new Set(a.sent.map((m) => JSON.parse(m)[1])).size).toBe(1);
  });

  it('replaces a socket that looks open but never answers, without waiting for the browser', async () => {
    const live = fakeSocket(true);
    const dead = fakeSocket(false);
    expect(await pingRelays([live, dead] as unknown as WebSocket[], 50)).toBe(1);
    expect(dead.closed).toBe(true);
    // Its owner's close handler ran at once, so the owner reconnects now.
    expect(dead.reconnected).toBe(true);
    expect(live.closed).toBe(false);
  });

  it('leaves sockets that are still connecting to their owner', async () => {
    const connecting = fakeSocket(false, 0);
    expect(await pingRelays([connecting] as unknown as WebSocket[], 50)).toBe(0);
    expect(connecting.closed).toBe(false);
    expect(connecting.sent).toEqual([]);
  });
});
