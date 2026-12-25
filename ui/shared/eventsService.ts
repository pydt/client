import { Injectable, signal } from "@angular/core";
import { Subject } from "rxjs";
import { environment } from "../environments/environment";

// What the api publishes to /users/<steamId> (api lib/eventsProvider.ts). "resync" is ours: sent after
// a reconnect, since anything published while we were disconnected is gone.
export interface PydtEvent {
  type: "newturn" | "newmessage" | "resync";
  gameId?: string;
}

// The parts of AppSync's WebSocket messages we use
interface AppSyncMessage {
  type: string;
  connectionTimeoutMs?: number;
  event?: string | string[];
  errors?: { errorType?: string; message?: string }[];
}

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 5 * 60 * 1000;
// AppSync's default; connection_ack tells us the real value
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 5 * 60 * 1000;
const MIN_KEEPALIVE_TIMEOUT_MS = 30 * 1000;
const MAX_KEEPALIVE_TIMEOUT_MS = 15 * 60 * 1000;

// From opening the socket to a confirmed subscription; normally takes well under a second
const SUBSCRIBE_TIMEOUT_MS = 30 * 1000;
// How long a subscription has to last before the retry delay starts over. Some networks let us subscribe and
// then drop the connection seconds later, and every reconnect also reloads the game list.
const STABLE_CONNECTION_MS = 60 * 1000;

const base64Url = (value: string) => btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Live updates from the PYDT AppSync Events API, over the browser's own WebSocket (no AWS SDK). The
// user's PYDT token is checked by the api's Lambda authorizer, which only lets them subscribe to their
// own channel. Reconnects with backoff when the connection drops, AppSync ends it (it lasts at most 24
// hours) or keep-alives stop (sleep, network change).
@Injectable()
export class EventsService {
  readonly events$ = new Subject<PydtEvent>();
  readonly connected = signal(false);

  private socket: WebSocket | null = null;
  private steamId = "";
  private token = "";
  private retries = 0;
  private everSubscribed = false;
  private subscribedAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
  private subscribeTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimeoutMs = DEFAULT_KEEPALIVE_TIMEOUT_MS;

  // Safe to call often: only reconnects when the user or token changed
  connect(steamId: string, token: string): void {
    if (!steamId || !token || !environment.eventsDomain) {
      return;
    }

    if (steamId === this.steamId && token === this.token && (this.socket || this.retryTimer)) {
      return;
    }

    this.disconnect();
    this.steamId = steamId;
    this.token = token;
    this.everSubscribed = false;
    this.open();
  }

  disconnect(): void {
    this.steamId = "";
    this.token = "";
    this.retries = 0;
    this.subscribedAt = 0;
    this.clearTimers();

    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.onclose = null;
      socket.close();
    }

    this.connected.set(false);
  }

  private get auth() {
    return { host: environment.eventsDomain, Authorization: this.token };
  }

  private open(): void {
    const socket = new WebSocket(`wss://${environment.eventsDomain}/event/realtime`, [
      "aws-appsync-event-ws",
      `header-${base64Url(JSON.stringify(this.auth))}`,
    ]);

    this.socket = socket;

    // Without this, a lost reply while connecting would leave us waiting with no live updates
    this.subscribeTimer = setTimeout(() => socket.close(), SUBSCRIBE_TIMEOUT_MS);

    socket.onopen = () => socket.send(JSON.stringify({ type: "connection_init" }));
    socket.onmessage = message => this.handleMessage(socket, message.data as string);
    socket.onclose = () => {
      if (this.socket === socket) {
        this.socket = null;
        this.connected.set(false);

        if (this.subscribedAt && Date.now() - this.subscribedAt >= STABLE_CONNECTION_MS) {
          this.retries = 0;
        }

        this.subscribedAt = 0;
        this.scheduleRetry();
      }
    };
  }

  private handleMessage(socket: WebSocket, raw: string): void {
    let message: AppSyncMessage;

    try {
      message = JSON.parse(raw) as AppSyncMessage;
    } catch {
      return;
    }

    switch (message.type) {
      case "connection_ack":
        // Clamp what the server sends so a bad value can't make the keep-alive check useless
        this.keepAliveTimeoutMs = Math.min(
          MAX_KEEPALIVE_TIMEOUT_MS,
          Math.max(MIN_KEEPALIVE_TIMEOUT_MS, Number(message.connectionTimeoutMs) || DEFAULT_KEEPALIVE_TIMEOUT_MS),
        );
        this.resetKeepAlive(socket);
        socket.send(
          JSON.stringify({
            type: "subscribe",
            id: `pydt-${this.steamId}`,
            channel: `/users/${this.steamId}`,
            authorization: this.auth,
          }),
        );
        break;

      case "ka":
        this.resetKeepAlive(socket);
        break;

      case "subscribe_success":
        // eslint-disable-next-line no-console
        console.log("Listening for PYDT events");
        this.clearSubscribeTimer();
        this.subscribedAt = Date.now();
        this.connected.set(true);

        if (this.everSubscribed) {
          this.events$.next({ type: "resync" });
        }

        this.everSubscribed = true;
        break;

      case "data":
        // A single JSON string in practice; AWS's docs show an array, so accept both
        for (const event of typeof message.event === "string" ? [message.event] : message.event || []) {
          try {
            this.events$.next(JSON.parse(event) as PydtEvent);
          } catch {
            // Not ours; ignore
          }
        }
        break;

      case "connection_error":
      case "subscribe_error":
      case "error":
        // eslint-disable-next-line no-console
        console.warn("PYDT events %s", message.type, message.errors);
        // Usually a bad or logged-out token. Close and let the backoff slow the retries down; a new
        // token (login, user switch) reconnects right away through connect().
        socket.close();
        break;
    }
  }

  private resetKeepAlive(socket: WebSocket): void {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
    }

    this.keepAliveTimer = setTimeout(() => socket.close(), this.keepAliveTimeoutMs);
  }

  private scheduleRetry(): void {
    this.clearTimers();

    if (!this.token) {
      return;
    }

    const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** this.retries) * (0.5 + Math.random() / 2);
    this.retries++;

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private clearSubscribeTimer(): void {
    if (this.subscribeTimer) {
      clearTimeout(this.subscribeTimer);
      this.subscribeTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearSubscribeTimer();

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }
}
