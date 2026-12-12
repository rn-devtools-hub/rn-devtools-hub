/**
 * WebSocket transport of the devtools SDK.
 * - Event batching (periodic flush)
 * - Offline ring buffer (events are never lost as long as the buffer
 *   is not full, the oldest ones are evicted)
 * - Automatic reconnection with backoff
 * - Bidirectional command channel (dashboard to app)
 */

import {
  CommandHandler,
  DevtoolsEvent,
  DevtoolsInitOptions,
  IncomingCommand,
} from "./types";
import { readAppIdentity } from "./context";

const DEFAULT_MAX_BUFFER = 1000;
/** 256 KB: large enough for a screen frame, small enough not to freeze
 * the JS thread when a backlog drains after a reconnection */
const DEFAULT_MAX_BATCH_BYTES = 262144;
const DEFAULT_FLUSH_MS = 300;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 10000;
const HEARTBEAT_INTERVAL_MS = 5000;
const CONNECTION_STALE_MS = 15000;
/** A hub answers a redirect-capable hello within this window, or never
 * (an older hub): past it, what was sent is no longer kept for replay */
const REPLAY_WINDOW_MS = 5000;
/** Bounds a redirect loop between two hubs that disagree */
const MAX_REDIRECTS = 5;
/** Failed attempts on a redirected port before going back to serverUrl */
const REDIRECT_FAILURES = 3;

/** ws://host:8973/path with another port, without the URL class (React
 * Native's does not implement setting a port) */
export const withPort = (url: string, port: number): string | null => {
  const match = /^(wss?:\/\/)(\[[^\]]+\]|[^/:?#]+)(:\d+)?(.*)$/.exec(url);
  return match ? `${match[1]}${match[2]}:${port}${match[4]}` : null;
};

export class DevtoolsTransport {
  private ws: WebSocket | null = null;
  private buffer: DevtoolsEvent[] = [];
  private nextEventId = 1;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private connectionStartedAt = 0;
  private lastServerActivity = 0;
  private heartbeatConfirmed = false;
  private stopped = false;
  private commandHandlers = new Map<string, CommandHandler>();
  /** Where the transport connects: serverUrl, or the port a hub sent it to */
  private currentUrl: string;
  private redirects = 0;
  private redirectFailures = 0;
  private opened = false;
  private openedAt = 0;
  /** Events sent since the socket opened, until the hub welcomes us: a
   * redirect puts them back in the buffer for the right hub */
  private replay: DevtoolsEvent[] = [];
  private readonly identity: { platform: string | null; appId: string | null };

  private readonly options: Required<
    Pick<
      DevtoolsInitOptions,
      "serverUrl" | "appName" | "maxBufferSize" | "flushIntervalMs" | "maxBatchBytes"
    >
  > & { deviceName: string; stableId: string | null };

  constructor(options: DevtoolsInitOptions) {
    this.options = {
      serverUrl: options.serverUrl,
      appName: options.appName,
      deviceName: options.deviceName ?? "device",
      stableId: options.stableId ?? null,
      maxBufferSize: options.maxBufferSize ?? DEFAULT_MAX_BUFFER,
      flushIntervalMs: options.flushIntervalMs ?? DEFAULT_FLUSH_MS,
      maxBatchBytes: Math.max(1024, options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES),
    };
    this.currentUrl = options.serverUrl;
    this.identity = readAppIdentity();
  }

  start(): void {
    this.stopped = false;
    this.connect();
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => this.flush(), this.options.flushIntervalMs);
    }
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => this.checkConnection(), HEARTBEAT_INTERVAL_MS);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
    this.ws = null;
  }

  get isConnected(): boolean {
    return !!this.ws && this.ws.readyState === 1; // OPEN
  }

  get bufferedCount(): number {
    return this.buffer.length;
  }

  /** Enqueues an event (ring buffer: oldest evicted when full) */
  enqueue(type: string, payload: unknown): DevtoolsEvent {
    const event: DevtoolsEvent = {
      id: this.nextEventId++,
      type,
      ts: Date.now(),
      payload,
    };
    this.buffer.push(event);
    if (this.buffer.length > this.options.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.options.maxBufferSize);
    }
    return event;
  }

  /** Registers a handler for a command coming from the dashboard */
  onCommand(command: string, handler: CommandHandler): void {
    this.commandHandlers.set(command, handler);
  }

  /**
   * Sends the current batch if connected.
   *
   * The buffer was bounded by a COUNT and drained whole, so a thousand
   * events of a few bytes and a thousand network responses of twenty
   * kilobytes produced the same "one batch": after a disconnection, the
   * reconnect flush serialized the entire backlog in one JSON.stringify
   * on the JS thread. The batch is now bounded in bytes as well, and what
   * does not fit stays in the buffer for the next tick, in order.
   */
  flush(): void {
    if (!this.isConnected || this.buffer.length === 0) return;

    const limit = this.options.maxBatchBytes;
    const parts: string[] = [];
    let size = 0;
    let taken = 0;
    for (const event of this.buffer) {
      let serialized: string;
      try {
        serialized = JSON.stringify(event);
      } catch {
        taken += 1; // unserializable: drop it rather than block the queue
        continue;
      }
      // Always send at least one event, even one over the limit on its
      // own: holding it back forever would be a silent stall
      if (parts.length && size + serialized.length > limit) break;
      parts.push(serialized);
      size += serialized.length + 1;
      taken += 1;
    }
    if (!parts.length) {
      this.buffer.splice(0, taken);
      return;
    }

    const events = this.buffer.splice(0, taken);
    try {
      this.ws!.send(`{"kind":"events","events":[${parts.join(",")}]}`);
    } catch {
      // Requeue at the head on send failure (without exceeding capacity)
      this.buffer = [...events, ...this.buffer].slice(-this.options.maxBufferSize);
      return;
    }
    if (Date.now() - this.openedAt <= REPLAY_WINDOW_MS) {
      this.replay = [...this.replay, ...events].slice(-this.options.maxBufferSize);
    } else if (this.replay.length) {
      this.replay = [];
    }
    // More waiting: drain on the next tick rather than in this one
    if (this.buffer.length) setTimeout(() => this.flush(), 0);
  }

  private connect(): void {
    if (this.stopped) return;

    this.opened = false;
    try {
      this.connectionStartedAt = Date.now();
      this.ws = new WebSocket(this.currentUrl);
    } catch {
      this.noteFailedAttempt();
      this.scheduleReconnect();
      return;
    }

    this.ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.redirectFailures = 0;
      this.opened = true;
      this.openedAt = Date.now();
      this.replay = [];
      this.lastServerActivity = Date.now();
      this.heartbeatConfirmed = false;
      try {
        this.ws?.send(
          JSON.stringify({
            kind: "hello",
            role: "device",
            appName: this.options.appName,
            deviceName: this.options.deviceName,
            stableId: this.options.stableId,
            platform: this.identity.platform,
            appId: this.identity.appId,
            // This SDK follows a redirect to another project's hub
            features: ["redirect"],
          })
        );
      } catch {
        // hello failed, reconnection will take care of it
      }
      this.flush();
    };

    this.ws.onmessage = (message: { data: unknown }) => {
      this.lastServerActivity = Date.now();
      this.handleIncoming(message.data);
    };

    this.ws.onerror = () => {
      // onclose will follow, reconnection is handled there
    };

    this.ws.onclose = () => {
      this.ws = null;
      if (!this.opened) this.noteFailedAttempt();
      this.scheduleReconnect();
    };
  }

  /** A redirected port that keeps refusing is given up: serverUrl is where
   * the app was configured to go, and the hub there can redirect again */
  private noteFailedAttempt(): void {
    if (this.currentUrl === this.options.serverUrl) return;
    this.redirectFailures += 1;
    if (this.redirectFailures >= REDIRECT_FAILURES) {
      this.currentUrl = this.options.serverUrl;
      this.redirectFailures = 0;
    }
  }

  /**
   * Another project's app reached this hub: the hub knows which hub it
   * belongs to, and sends it there. What was already sent to the wrong hub
   * is put back at the head of the buffer, so the right one receives the
   * whole run, app.info included.
   */
  private redirect(port: unknown): void {
    const next = Number(port);
    if (!Number.isInteger(next) || next < 1 || next > 65535) return;
    if (this.redirects >= MAX_REDIRECTS) return;
    const url = withPort(this.options.serverUrl, next);
    if (!url || url === this.currentUrl) return;
    this.redirects += 1;
    this.currentUrl = url;
    this.redirectFailures = 0;
    this.reconnectAttempt = 0;
    this.buffer = [...this.replay, ...this.buffer].slice(-this.options.maxBufferSize);
    this.replay = [];
    try {
      this.ws?.close();
    } catch {
      this.ws = null;
      this.scheduleReconnect();
    }
  }

  /** The URL this transport connects to now */
  get url(): string {
    return this.currentUrl;
  }

  /** Detects half-open sockets. Mobile networks, a restarted hub and an app
   * returning from a suspended native activity can leave readyState looking
   * open even though no command can cross it. The application-level ping is
   * portable across the React Native WebSocket implementations. */
  private checkConnection(): void {
    if (this.stopped || !this.ws) return;
    const now = Date.now();
    if (this.ws.readyState === 0 && now - this.connectionStartedAt > CONNECTION_STALE_MS) {
      try { this.ws.close(); } catch { this.ws = null; this.scheduleReconnect(); }
      return;
    }
    if (!this.isConnected) return;
    // Older hubs ignore the application heartbeat. Preserve SDK backwards
    // compatibility by enforcing the deadline only after this hub proved it
    // understands pong messages.
    if (this.heartbeatConfirmed && now - this.lastServerActivity > CONNECTION_STALE_MS) {
      try { this.ws.close(); } catch { this.ws = null; this.scheduleReconnect(); }
      return;
    }
    try {
      this.ws.send(JSON.stringify({ kind: "ping", ts: now }));
    } catch {
      try { this.ws.close(); } catch { this.ws = null; this.scheduleReconnect(); }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt++),
      RECONNECT_MAX_MS
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async handleIncoming(raw: unknown): Promise<void> {
    let parsed: IncomingCommand & { kind?: string };
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (parsed?.kind === "pong") {
      this.heartbeatConfirmed = true;
      return;
    }
    if (parsed?.kind === "welcome") {
      this.replay = [];
      return;
    }
    if (parsed?.kind === "redirect") {
      this.redirect((parsed as { port?: unknown }).port);
      return;
    }
    if (parsed?.type !== "command" || !parsed.command) return;

    const handler = this.commandHandlers.get(parsed.command);
    let result: unknown;
    let error: string | undefined;

    if (!handler) {
      error = `Unknown command: ${parsed.command}`;
    } else {
      try {
        result = await handler(parsed.payload);
      } catch (e: unknown) {
        error = e instanceof Error ? e.message : String(e);
      }
    }

    if (parsed.requestId && this.isConnected) {
      try {
        this.ws!.send(
          JSON.stringify({
            kind: "commandResult",
            requestId: parsed.requestId,
            command: parsed.command,
            result,
            error,
          })
        );
      } catch {
        // the dashboard will ask again
      }
    }
  }
}
