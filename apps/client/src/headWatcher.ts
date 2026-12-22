import type { HeadContext } from "./shadow/types";

interface WebSocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface HeadWatcherOptions {
  urls: string[];
  logTag: string;
  onHead: (head: HeadContext) => void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  gapThresholdMs?: number;
  webSocketImpl?: WebSocketConstructor;
}

interface SourceState {
  reconnectAttempt: number;
  reconnectTimer?: NodeJS.Timeout;
  ws?: WebSocketLike;
  lastHeadAt?: number;
  openedAt?: number;
  gapLogged: boolean;
}

interface HeadArrival {
  firstAt: number;
  firstSource: string;
  sources: Map<string, number>;
}

interface SubscriptionMessage {
  id?: number;
  error?: unknown;
  method?: string;
  params?: {
    result?: {
      number?: string;
    };
  };
}

function getDefaultWebSocket(): WebSocketConstructor | undefined {
  return (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
}

export function startHeadWatcher(options: HeadWatcherOptions): () => void {
  const {
    urls,
    logTag,
    onHead,
    reconnectDelayMs = 1_000,
    maxReconnectDelayMs = 30_000,
    gapThresholdMs = 10_000,
  } = options;

  const WebSocketImpl = options.webSocketImpl ?? getDefaultWebSocket();
  if (!WebSocketImpl) {
    console.error(`${logTag}head watcher unavailable: global WebSocket is not defined`);
    return () => {};
  }

  if (urls.length === 0) return () => {};

  let stopped = false;
  let lastProcessedBlock: bigint | undefined;
  const blocks = new Map<bigint, HeadArrival>();
  const sources = new Map<string, SourceState>();

  const scheduleReconnect = (url: string, state: SourceState) => {
    if (stopped || state.reconnectTimer) return;

    const delay = Math.min(
      reconnectDelayMs * 2 ** Math.min(state.reconnectAttempt, 10),
      maxReconnectDelayMs,
    );
    state.reconnectAttempt += 1;
    console.warn(`${logTag}head watcher reconnecting source=${url} inMs=${delay}`);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = undefined;
      connect(url, state);
    }, delay);
    state.reconnectTimer.unref?.();
  };

  const handleMessage = (url: string, state: SourceState, raw: unknown) => {
    let message: SubscriptionMessage;
    try {
      const text =
        typeof raw === "string"
          ? raw
          : raw instanceof Uint8Array
            ? new TextDecoder().decode(raw)
            : String(raw);
      message = JSON.parse(text) as SubscriptionMessage;
    } catch (error) {
      console.warn(`${logTag}head watcher invalid message source=${url}`, error);
      return;
    }

    if (message.error !== undefined) {
      console.warn(`${logTag}head watcher subscription error source=${url}`, message.error);
      return;
    }

    if (message.method !== "eth_subscription" || message.params?.result?.number === undefined) {
      return;
    }

    let blockNumber: bigint;
    try {
      blockNumber = BigInt(message.params.result.number);
    } catch (error) {
      console.warn(`${logTag}head watcher invalid block number source=${url}`, error);
      return;
    }

    const now = Date.now();
    const gapMs = state.lastHeadAt === undefined ? undefined : now - state.lastHeadAt;
    state.lastHeadAt = now;
    state.gapLogged = false;

    console.log(
      `${logTag}head source=${url} block=${blockNumber} arrival=${new Date(now).toISOString()}${
        gapMs === undefined ? "" : ` gapMs=${gapMs}`
      }`,
    );

    if (gapMs !== undefined && gapMs > gapThresholdMs) {
      console.warn(`${logTag}head source gap source=${url} gapMs=${gapMs}`);
    }

    const existing = blocks.get(blockNumber);
    if (existing === undefined) {
      blocks.set(blockNumber, {
        firstAt: now,
        firstSource: url,
        sources: new Map([[url, now]]),
      });

      if (lastProcessedBlock === undefined || blockNumber > lastProcessedBlock) {
        lastProcessedBlock = blockNumber;
        try {
          onHead({
            blockNumber,
            headAt: new Date(now).toISOString(),
            source: url,
          });
        } catch (error) {
          console.error(`${logTag}head watcher onHead failed`, error);
        }
      }
    } else if (!existing.sources.has(url)) {
      existing.sources.set(url, now);
      console.log(
        `${logTag}head source=${url} block=${blockNumber} deltaFromFirstMs=${
          now - existing.firstAt
        } firstSource=${existing.firstSource}`,
      );
    }

    if (blocks.size > 100) {
      for (const knownBlock of blocks.keys()) {
        if (knownBlock < blockNumber - 100n) blocks.delete(knownBlock);
      }
    }
  };

  const connect = (url: string, state: SourceState) => {
    if (stopped) return;

    let ws: WebSocketLike;
    try {
      ws = new WebSocketImpl(url);
    } catch (error) {
      console.warn(`${logTag}head watcher failed to create socket source=${url}`, error);
      scheduleReconnect(url, state);
      return;
    }

    state.ws = ws;
    state.openedAt = undefined;

    ws.onopen = () => {
      if (stopped) {
        ws.close();
        return;
      }
      state.openedAt = Date.now();
      state.reconnectAttempt = 0;
      state.gapLogged = false;
      console.log(`${logTag}head watcher connected source=${url}`);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_subscribe",
          params: ["newHeads"],
        }),
      );
    };

    ws.onmessage = (event) => {
      if (!stopped) handleMessage(url, state, event.data);
    };

    ws.onerror = () => {
      if (!stopped) console.warn(`${logTag}head watcher error source=${url}`);
    };

    ws.onclose = () => {
      if (state.ws === ws) state.ws = undefined;
      if (stopped) return;
      console.warn(`${logTag}head watcher disconnected source=${url}`);
      scheduleReconnect(url, state);
    };
  };

  for (const url of urls) {
    const state: SourceState = {
      reconnectAttempt: 0,
      gapLogged: false,
    };
    sources.set(url, state);
    connect(url, state);
  }

  const watchdog = setInterval(
    () => {
      if (stopped) return;
      const now = Date.now();
      for (const [url, state] of sources) {
        const baseline = state.lastHeadAt ?? state.openedAt;
        if (baseline === undefined) continue;
        if (!state.gapLogged && now - baseline > gapThresholdMs) {
          state.gapLogged = true;
          console.warn(
            `${logTag}head source gap source=${url} silentMs=${now - baseline} (other sources continue)`,
          );
        }
      }
    },
    Math.min(Math.max(gapThresholdMs / 2, 1_000), 5_000),
  );
  watchdog.unref?.();

  return () => {
    stopped = true;
    clearInterval(watchdog);
    for (const state of sources.values()) {
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      try {
        state.ws?.close();
      } catch {
        // Ignore socket close errors during shutdown.
      }
    }
  };
}
