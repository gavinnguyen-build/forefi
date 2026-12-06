import { Redis } from "ioredis";
import { wire } from "./json.js";

/** Redis pub/sub to the API's websocket relay (docs/ARCHITECTURE.md "Realtime"). */
export interface Publisher {
  publish(userId: string, message: Record<string, unknown>): Promise<void>;
}

/** Tiny TTL cache (Redis in prod, memory in tests). */
export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  del(key: string): Promise<void>;
}

export class RedisBus implements Publisher, Cache {
  constructor(private readonly redis: Redis) {}
  async publish(userId: string, message: Record<string, unknown>): Promise<void> {
    try {
      await this.redis.publish(`forefi:user:${userId}`, JSON.stringify(wire(message)));
    } catch (err) {
      console.warn("[executor] redis publish failed:", err instanceof Error ? err.message : err);
    }
  }
  async get(key: string): Promise<string | null> {
    try {
      return await this.redis.get(key);
    } catch {
      return null;
    }
  }
  async set(key: string, value: string, ttlSec: number): Promise<void> {
    try {
      await this.redis.set(key, value, "EX", Math.max(1, ttlSec));
    } catch {
      /* cache only */
    }
  }
  async del(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch {
      /* cache only */
    }
  }
  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === "PONG";
    } catch {
      return false;
    }
  }
}

export class MemoryBus implements Publisher, Cache {
  readonly published: { userId: string; message: Record<string, unknown> }[] = [];
  private readonly store = new Map<string, { value: string; until: number }>();
  async publish(userId: string, message: Record<string, unknown>): Promise<void> {
    this.published.push({ userId, message: wire(message) as Record<string, unknown> });
  }
  async get(key: string): Promise<string | null> {
    const e = this.store.get(key);
    if (!e || e.until < Date.now()) return null;
    return e.value;
  }
  async set(key: string, value: string, ttlSec: number): Promise<void> {
    this.store.set(key, { value, until: Date.now() + ttlSec * 1000 });
  }
  async del(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export function connectRedis(url: string): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false });
  redis.on("error", (err: Error) => console.warn("[executor] redis:", err.message));
  return redis;
}
