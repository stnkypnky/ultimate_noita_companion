// How paired devices reach each other. The engine only sees this interface, so tests and same-device
// tabs can swap the WebRTC transport for an in-memory or BroadcastChannel one.

export type Transport = {
  /** Send to one peer, or to everyone when `to` is left out. */
  send: (msg: unknown, to?: string) => void;
  onMessage: (fn: (msg: unknown, from: string) => void) => void;
  onPeer: (fn: (peer: string, joined: boolean) => void) => void;
  leave: () => void;
  /**
   * Check that the rendezvous servers still answer, replacing any connection that has gone quiet. Resolves
   * to how many answered. Transports without such servers leave it out.
   */
  checkRelays?: () => Promise<number>;
};

/** Messages bigger than this are dropped unread (a full sync is a few KB; builds lists stay well under). */
export const MAX_MESSAGE_BYTES = 512 * 1024;

const APP_ID = 'ultimate-noita-companion';

/**
 * Nostr relays that carry the handshake. Every device must share at least one, so changing this list strands
 * devices still on an older build unless some entries stay: the first two are the ones Trystero's default pick
 * gave older builds that still work. The rest accepted Trystero's ephemeral events when tested (2026-12).
 * Left out: relay.damus.io (rate-limits, then bans, the announce rate), offchain.pub (web-of-trust only), and
 * nos.lol, nostr.mom and nostr.oxtr.dev: they rate-limit a home with several devices behind one address,
 * which slowed finding a device again after a drop.
 */
export const RELAYS = [
  'wss://testr.nymble.world',
  'wss://nostr.red5d.dev',
  'wss://relay.primal.net',
  'wss://cdn.satellite.earth',
  'wss://relay.nostr.net',
];

/**
 * The ping's subscription id. Reusing one id replaces the previous ping on the relay, so it needn't be closed:
 * a CLOSE draws a CLOSED reply on some relays, which Trystero takes as its own subscription failing and answers
 * by resubscribing and announcing again on that relay, inviting rate limits.
 */
const PING_SUB = 'noita-companion-ping';

/** How long a relay gets to answer a ping before its connection counts as dead. */
const RELAY_PING_MS = 6000;

/**
 * Ping each open relay socket; replace the ones that stay silent. A socket can look open long after its
 * connection died (the device slept, the Wi-Fi changed, the router dropped it), and Trystero only reconnects
 * when the socket reports closing. Meanwhile no announcements arrive and devices can't find each other again.
 */
export async function pingRelays(sockets: WebSocket[], timeoutMs = RELAY_PING_MS): Promise<number> {
  const alive = await Promise.all(
    sockets.map(
      (ws) =>
        new Promise<boolean>((resolve) => {
          if (ws.readyState !== WebSocket.OPEN) return resolve(false);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (ok: boolean) => {
            clearTimeout(timer);
            ws.removeEventListener('message', onMessage);
            resolve(ok);
          };
          // Any reply proves the connection lives (some relays answer a REQ with a NOTICE, not an EOSE).
          const onMessage = () => finish(true);
          ws.addEventListener('message', onMessage);
          timer = setTimeout(() => {
            finish(false);
            dropSocket(ws);
          }, timeoutMs);
          try {
            // A query that matches nothing: the relay answers at once with end-of-stored-events.
            ws.send(JSON.stringify(['REQ', PING_SUB, { ids: ['0'.repeat(64)], limit: 1 }]));
          } catch {
            clearTimeout(timer);
            finish(false);
            dropSocket(ws);
          }
        }),
    ),
  );
  return alive.filter(Boolean).length;
}

/**
 * Close a dead socket and have its owner reconnect now. On a dead connection the close handshake can't
 * finish, so the browser may hold off the close event for up to a minute: run the owner's handler at once.
 */
function dropSocket(ws: WebSocket) {
  const onClose = ws.onclose;
  ws.onclose = null;
  ws.onmessage = null;
  try {
    ws.close();
  } catch {
    /* already closed */
  }
  onClose?.call(ws, new CloseEvent('close'));
}

/**
 * WebRTC through Trystero. Public Nostr relays only carry the handshake, which Trystero encrypts with the
 * room password (the pairing key); data then flows peer to peer, directly over the LAN when devices share one.
 */
export async function p2pTransport(roomId: string, password: string): Promise<Transport> {
  const { joinRoom, getRelaySockets, resumeRelayReconnection } = await import('trystero');
  const room = joinRoom({ appId: APP_ID, password, maxReceiveBytes: MAX_MESSAGE_BYTES, relayConfig: { urls: RELAYS } }, roomId);
  const action = room.makeAction<string>('sync');
  let onMsg: (msg: unknown, from: string) => void = () => {};
  action.onMessage = (data, { peerId }) => {
    if (typeof data !== 'string' || data.length > MAX_MESSAGE_BYTES) return;
    try {
      onMsg(JSON.parse(data), peerId);
    } catch {
      /* not JSON: ignore */
    }
  };
  return {
    send: (msg, to) => void action.send(JSON.stringify(msg), to ? { target: to } : undefined).catch(() => {}),
    onMessage: (fn) => (onMsg = fn),
    onPeer: (fn) => {
      room.onPeerJoin = (p) => fn(p, true);
      room.onPeerLeave = (p) => fn(p, false);
    },
    leave: () => void room.leave(),
    checkRelays: () => {
      // Trystero holds reconnection while the browser says it's offline and resumes on the "online" event,
      // which a device waking from sleep can miss.
      if (navigator.onLine !== false) resumeRelayReconnection();
      return pingRelays(Object.values(getRelaySockets()));
    },
  };
}

/** Same-device transport over BroadcastChannel (used by the e2e tests; opt in with localStorage sync-transport=local). */
export function broadcastTransport(roomId: string): Transport {
  const me = Math.random().toString(36).slice(2);
  const ch = new BroadcastChannel(`sync:${roomId}`);
  let onMsg: (msg: unknown, from: string) => void = () => {};
  let onPeer: (peer: string, joined: boolean) => void = () => {};
  const known = new Set<string>();
  type Frame = { k: 'hi' | 'hi-back' | 'bye' | 'msg'; from: string; to?: string; data?: string };
  const post = (f: Frame) => ch.postMessage(f);
  ch.onmessage = (e: MessageEvent<Frame>) => {
    const f = e.data;
    if (!f || f.from === me || (f.to && f.to !== me)) return;
    if (f.k === 'hi' || f.k === 'hi-back') {
      if (f.k === 'hi') post({ k: 'hi-back', from: me, to: f.from });
      if (!known.has(f.from)) {
        known.add(f.from);
        onPeer(f.from, true);
      }
    } else if (f.k === 'bye') {
      if (known.delete(f.from)) onPeer(f.from, false);
    } else if (f.k === 'msg' && known.has(f.from) && typeof f.data === 'string' && f.data.length <= MAX_MESSAGE_BYTES) {
      try {
        onMsg(JSON.parse(f.data), f.from);
      } catch {
        /* ignore */
      }
    }
  };
  // Announce after the engine has had a chance to register its handlers.
  setTimeout(() => post({ k: 'hi', from: me }), 0);
  return {
    send: (msg, to) => post({ k: 'msg', from: me, to, data: JSON.stringify(msg) }),
    onMessage: (fn) => (onMsg = fn),
    onPeer: (fn) => (onPeer = fn),
    leave: () => {
      post({ k: 'bye', from: me });
      ch.close();
    },
  };
}

/** Two or more transports wired together in memory, for unit tests. */
export function memoryHub() {
  const nodes = new Map<string, { msg: (m: unknown, from: string) => void; peer: (p: string, j: boolean) => void }>();
  let n = 0;
  return {
    connect(): Transport {
      const id = `peer${++n}`;
      const node = { msg: (_m: unknown, _f: string) => {}, peer: (_p: string, _j: boolean) => {} };
      queueMicrotask(() => {
        for (const [other, o] of nodes) {
          o.peer(id, true);
          node.peer(other, true);
        }
        nodes.set(id, node);
      });
      return {
        // Round-trip through JSON like a real wire, asynchronously.
        send: (msg, to) => {
          const wire = JSON.stringify(msg);
          for (const [other, o] of nodes) if (other !== id && (!to || to === other)) queueMicrotask(() => o.msg(JSON.parse(wire), id));
        },
        onMessage: (fn) => (node.msg = fn),
        onPeer: (fn) => (node.peer = fn),
        leave: () => {
          nodes.delete(id);
          for (const o of nodes.values()) o.peer(id, false);
        },
      };
    },
  };
}
