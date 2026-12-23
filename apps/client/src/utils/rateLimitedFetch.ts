export interface RateLimitedFetchConfig {
  maxRequestsPerSecond: number;
  burst?: number;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Wrap fetch with a token-bucket limiter so RPC requests stay under the provider's RPS cap.
 * Burst tokens allow short event-driven spikes without paying per-request spacing delay.
 */
export function createRateLimitedFetch(
  config: RateLimitedFetchConfig,
  baseFetch: FetchLike = fetch,
): FetchLike {
  const maxRps = Math.max(config.maxRequestsPerSecond, 0.1);
  const maxTokens = Math.max(config.burst ?? Math.ceil(maxRps), 1);

  let tokens = maxTokens;
  let lastRefill = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const waiters: (() => void)[] = [];

  const refill = () => {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, now - lastRefill) / 1000;
    if (elapsedSeconds > 0) {
      tokens = Math.min(maxTokens, tokens + elapsedSeconds * maxRps);
      lastRefill = now;
    }
  };

  const pump = () => {
    timer = undefined;
    refill();

    while (waiters.length > 0 && tokens >= 1) {
      tokens -= 1;
      const resolve = waiters.shift();
      resolve?.();
    }

    if (waiters.length > 0 && timer === undefined) {
      refill();
      const secondsNeeded = Math.max(0, 1 - tokens) / maxRps;
      const delayMs = Math.max(1, Math.ceil(secondsNeeded * 1000));
      timer = setTimeout(pump, delayMs);
      timer.unref?.();
    }
  };

  const acquire = () =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
      if (timer === undefined) pump();
    });

  return async (input, init) => {
    await acquire();
    return baseFetch(input, init);
  };
}
