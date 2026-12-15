import { LIVE_CLOSE, type LiveServerMessage } from '@sync-link/protocol';

/** Event types differ between WebSocket implementations. */
type Handler = ((ev: any) => void) | null;

/**
 * The part of a WebSocket the client uses: the browser's, Node's global one and the `ws`
 * package's all fit. `readyState` 1 means open (a socket may be handed over open already).
 */
export interface LiveSocket {
  readonly readyState: number;
  onopen: Handler;
  onmessage: Handler;
  onclose: Handler;
  onerror: Handler;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Opens a new connection to GET /sync/v1/live. */
export type OpenLiveSocket = () => LiveSocket | Promise<LiveSocket>;

/** The global WebSocket (browsers, Node 22+) against the server's sync URL, e.g. `https://sync.example.com`. */
export function liveSocket(baseUrl: string): OpenLiveSocket {
  const url = `${baseUrl.replace(/\/+$/, '').replace(/^http/, 'ws')}/sync/v1/live`;
  return () => new WebSocket(url) as unknown as LiveSocket;
}

export interface LiveOptions {
  /** First wait before reconnecting; doubles up to `maxDelayMs`, with jitter. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** How often the client pings; a connection silent for two of these is given up. */
  pingMs?: number;
}

/**
 * - `connecting`: opening or signing in.
 * - `online`: connected; the server says when to sync.
 * - `offline`: waiting to reconnect.
 * - `stopped`: not connected and not trying (stopped by the app, signed out, blocked, replaced).
 */
export type LiveState = 'connecting' | 'online' | 'offline' | 'stopped';

/** What the live connection needs from its client. */
export interface LiveHost {
  token(): Promise<string | null>;
  sync(): void;
  state(state: LiveState): void;
  /** The server closed the connection for good: `invalid_token`, `device_blocked`, `user_disabled`, `replaced`. */
  ended(code: string, message: string): void;
}

/** One live connection with reconnects (docs/protocol.md, "Live notifications"). */
export class LiveConnection {
  private socket: LiveSocket | null = null;
  private stopped = false;
  private delay: number;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  private readonly minDelay: number;
  private readonly maxDelay: number;
  private readonly pingMs: number;

  constructor(
    private readonly open: OpenLiveSocket,
    private readonly host: LiveHost,
    options: LiveOptions = {},
  ) {
    this.minDelay = options.minDelayMs ?? 1000;
    this.maxDelay = options.maxDelayMs ?? 60_000;
    this.pingMs = options.pingMs ?? 25_000;
    this.delay = this.minDelay;
  }

  start() {
    void this.connect();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, 'stopped');
    this.host.state('stopped');
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
  }

  private async connect() {
    this.retryTimer = null;
    if (this.stopped) return;
    const token = await this.host.token();
    if (!token) return this.end('not_signed_in', 'Sign in first');
    this.host.state('connecting');
    let socket: LiveSocket;
    try {
      socket = await this.open();
    } catch {
      return this.retry();
    }
    if (this.stopped) {
      socket.close(1000, 'stopped');
      return;
    }
    this.socket = socket;
    const opened = () => {
      if (socket !== this.socket) return;
      this.lastHeard = Date.now();
      socket.send(JSON.stringify({ type: 'auth', token }));
      this.pingTimer = setInterval(() => this.ping(socket), this.pingMs);
      (this.pingTimer as { unref?: () => void }).unref?.();
    };
    socket.onopen = opened;
    socket.onerror = () => undefined; // a close follows
    socket.onmessage = (ev: { data: unknown }) => {
      if (socket !== this.socket) return;
      this.lastHeard = Date.now();
      let message: LiveServerMessage;
      try {
        message = JSON.parse(String(ev.data)) as LiveServerMessage;
      } catch {
        return;
      }
      if (message.type === 'hello') {
        this.delay = this.minDelay;
        this.host.state('online');
        // Changes made while the device was not connected were not announced.
        this.host.sync();
      } else if (message.type === 'sync') {
        this.host.sync();
      }
    };
    socket.onclose = (ev: { code?: number; reason?: unknown }) => {
      if (socket !== this.socket) return;
      this.socket = null;
      this.closed(ev.code ?? 1006, String(ev.reason ?? ''));
    };
    if (socket.readyState === 1) opened();
  }

  private ping(socket: LiveSocket) {
    if (socket !== this.socket) return;
    if (Date.now() - this.lastHeard > 2 * this.pingMs) {
      // Silent too long: the connection is gone even if no close arrives.
      this.socket = null;
      socket.close(4000, 'timeout');
      this.retry();
      return;
    }
    try {
      socket.send(JSON.stringify({ type: 'ping' }));
    } catch {
      // The close follows.
    }
  }

  private closed(code: number, reason: string) {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.stopped) return;
    if (code === LIVE_CLOSE.invalidToken) return this.end('invalid_token', 'The device token is not valid: sign in again');
    if (code === LIVE_CLOSE.forbidden) return this.end(reason || 'device_blocked', 'The admin stopped this device or user');
    if (code === LIVE_CLOSE.replaced) return this.end('replaced', 'The device opened another live connection');
    this.retry();
  }

  private end(code: string, message: string) {
    this.stopped = true;
    this.clearTimers();
    this.host.state('stopped');
    this.host.ended(code, message);
  }

  private retry() {
    if (this.stopped) return;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.host.state('offline');
    const wait = this.delay * (0.75 + Math.random() * 0.5);
    this.delay = Math.min(this.delay * 2, this.maxDelay);
    this.retryTimer = setTimeout(() => void this.connect(), wait);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }
}
