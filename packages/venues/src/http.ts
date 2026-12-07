/**
 * Tiny HTTP layer shared by the venue adapters: global fetch (Node 20+),
 * per-request timeout, retry with backoff on 429/5xx/network errors, a typed
 * error carrying status + body, and a token-bucket rate limiter with two
 * priorities so that trading calls are never queued behind price polling.
 */

export const USER_AGENT = "forefi/0.1";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type Priority = "high" | "low";

export class VenueHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly method: string;
  readonly url: string;

  /** `status` 0 = no HTTP response (network error or timeout). */
  constructor(method: string, url: string, status: number, body: unknown, cause?: unknown) {
    super(`${method} ${url} → ${status === 0 ? "network error" : status}`, cause === undefined ? undefined : { cause });
    this.name = "VenueHttpError";
    this.method = method;
    this.url = url;
    this.status = status;
    this.body = body;
  }
}

/** Resolves after `ms`, or early (without throwing) when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function abortError(): Error {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Token bucket. `acquire("high")` jumps ahead of every queued "low" caller. */
export class RateLimiter {
  private tokens: number;
  private last: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly queues: Record<Priority, Waiter[]> = { high: [], low: [] };
  private readonly ratePerSec: number;
  private readonly burst: number;
  private readonly now: () => number;

  constructor(opts: { ratePerSec: number; burst?: number; now?: () => number }) {
    if (!(opts.ratePerSec > 0)) throw new Error("ratePerSec must be > 0");
    this.ratePerSec = opts.ratePerSec;
    this.burst = Math.max(1, opts.burst ?? 1);
    this.now = opts.now ?? Date.now;
    this.tokens = this.burst;
    this.last = this.now();
  }

  acquire(priority: Priority = "low", signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const w: Waiter = { resolve, reject, signal };
      if (signal) {
        w.onAbort = () => {
          const q = this.queues[priority];
          const i = q.indexOf(w);
          if (i >= 0) q.splice(i, 1);
          reject(abortError());
        };
        signal.addEventListener("abort", w.onAbort, { once: true });
      }
      this.queues[priority].push(w);
      this.pump();
    });
  }

  /** Drop all tokens and pause refills, e.g. after a 429 told us when the window resets. */
  penalize(ms: number): void {
    this.tokens = 0;
    // Never shortens a pause already in force.
    this.last = Math.max(this.last, this.now() + Math.max(0, ms));
  }

  private pump(): void {
    const now = this.now();
    if (now > this.last) {
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.ratePerSec);
      this.last = now;
    }
    for (;;) {
      const q = this.queues.high.length ? this.queues.high : this.queues.low;
      if (!q.length || this.tokens < 1) break;
      this.tokens -= 1;
      const w = q.shift()!;
      if (w.onAbort) w.signal?.removeEventListener("abort", w.onAbort);
      w.resolve();
    }
    const waiting = this.queues.high.length + this.queues.low.length;
    if (waiting && this.timer === undefined) {
      const paused = Math.max(0, this.last - now);
      const ms = paused + Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pump();
      }, Math.max(1, ms));
    }
  }
}

export interface HttpClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  limiter?: RateLimiter;
  /** Per attempt. */
  timeoutMs?: number;
  /** Extra attempts after the first one, for 429 / 5xx / network errors. */
  retries?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  fetch?: FetchLike;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  signal?: AbortSignal;
  priority?: Priority;
  headers?: Record<string, string>;
  retries?: number;
  timeoutMs?: number;
}

export interface HttpClient {
  request<T>(method: string, path: string, opts?: RequestOptions): Promise<T>;
  get<T>(path: string, opts?: RequestOptions): Promise<T>;
  post<T>(path: string, body?: unknown, opts?: RequestOptions): Promise<T>;
  del<T>(path: string, body?: unknown, opts?: RequestOptions): Promise<T>;
}

function buildUrl(baseUrl: string, path: string, query?: RequestOptions["query"]): string {
  const base = baseUrl.replace(/\/+$/, "");
  let url = /^https?:\/\//.test(path) ? path : `${base}${path.startsWith("/") || path === "" ? "" : "/"}${path}`;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += (url.includes("?") ? "&" : "?") + s;
  }
  return url;
}

function parseBody(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** How long the server asked us to wait, from Retry-After or x-ratelimit-reset (unix seconds). */
function serverBackoffMs(res: Response, nowMs: number): number | undefined {
  const ra = res.headers.get("retry-after");
  if (ra && /^\d+(\.\d+)?$/.test(ra.trim())) return Math.ceil(Number(ra) * 1000);
  const reset = res.headers.get("x-ratelimit-reset");
  if (reset && /^\d+$/.test(reset.trim())) {
    const ms = Number(reset) * 1000 - nowMs;
    if (ms > 0) return ms;
  }
  return undefined;
}

/**
 * The window is spent (`x-ratelimit-remaining` ≤ 0): how long until `x-ratelimit-reset`
 * (unix seconds). undefined when the headers are absent or there is budget left.
 */
export function exhaustedWindowMs(headers: Pick<Headers, "get">, nowMs: number): number | undefined {
  const rem = headers.get("x-ratelimit-remaining");
  if (rem === null || !/^-?\d+$/.test(rem.trim()) || Number(rem) > 0) return undefined;
  const reset = headers.get("x-ratelimit-reset");
  if (!reset || !/^\d+$/.test(reset.trim())) return 1_000;
  const ms = Number(reset) * 1000 - nowMs;
  return ms > 0 ? ms : undefined;
}

export function createHttpClient(o: HttpClientOptions): HttpClient {
  const doFetch: FetchLike = o.fetch ?? ((input, init) => fetch(input, init));
  const doSleep = o.sleep ?? sleep;
  const maxBackoff = o.maxBackoffMs ?? 20_000;
  const baseBackoff = o.backoffMs ?? 500;

  async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = buildUrl(o.baseUrl, path, opts.query);
    const retries = opts.retries ?? o.retries ?? 3;
    const timeoutMs = opts.timeoutMs ?? o.timeoutMs ?? 15_000;
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": USER_AGENT,
      ...o.headers,
      ...opts.headers,
    };
    let payload: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(opts.body);
    }

    let lastErr: VenueHttpError | undefined;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (opts.signal?.aborted) throw abortError();
      if (o.limiter) await o.limiter.acquire(opts.priority ?? "low", opts.signal);

      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let wait: number | undefined;
      try {
        const res = await doFetch(url, { method, headers, body: payload, signal: ctl.signal });
        // Budget headers on any response: the window is shared with other processes of the same
        // organisation, so pause the bucket when the server says it is empty, before a 429.
        const exhausted = res.headers ? exhaustedWindowMs(res.headers, Date.now()) : undefined;
        if (exhausted !== undefined) o.limiter?.penalize(Math.min(exhausted, maxBackoff * 3));
        const body = parseBody(await res.text());
        if (res.ok) return body as T;
        lastErr = new VenueHttpError(method, url, res.status, body);
        if (res.status !== 429 && res.status < 500) throw lastErr;
        if (res.status === 429) {
          wait = serverBackoffMs(res, Date.now());
          if (wait !== undefined) o.limiter?.penalize(Math.min(wait, maxBackoff));
        }
      } catch (e) {
        if (e instanceof VenueHttpError && e.status !== 429 && e.status < 500 && e.status !== 0) throw e;
        if (opts.signal?.aborted) throw abortError();
        if (!(e instanceof VenueHttpError)) lastErr = new VenueHttpError(method, url, 0, null, e);
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }

      if (attempt === retries) break;
      // Exponential backoff with jitter; never shorter than what the server asked for.
      const expo = baseBackoff * 2 ** attempt;
      const jittered = expo / 2 + Math.random() * (expo / 2);
      await doSleep(Math.min(maxBackoff, Math.max(wait ?? 0, jittered)), opts.signal);
    }
    throw lastErr ?? new VenueHttpError(method, url, 0, null);
  }

  return {
    request,
    get: (path, opts) => request("GET", path, opts),
    post: (path, body, opts) => request("POST", path, { ...opts, body }),
    del: (path, body, opts) => request("DELETE", path, { ...opts, body }),
  };
}
