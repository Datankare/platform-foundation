/**
 * Redis Cache Provider.
 *
 * Designed for Upstash Redis (serverless, Vercel-native) but works
 * with any Redis that exposes a REST API or @upstash/redis-compatible client.
 *
 * Uses fetch-based HTTP calls (no native TCP sockets) so it works in
 * serverless/edge environments where persistent connections aren't available.
 *
 * Abstraction: consumers never import this directly — they use CacheProvider
 * from the barrel export. Swapping to Redis Cloud, ElastiCache, or Valkey
 * is a config change, not a code change.
 *
 * @module platform/cache
 * @see ADR-015 GenAI-Native Stack
 */

import type {
  CacheGetOptions,
  CacheHealthStatus,
  CacheProvider,
  CacheSetOptions,
} from "./types";
import { fetchWithTimeout } from "@/lib/fetchWithTimeout";
import { isSecret, type Secret } from "@/platform/kernel/secret";
import { PROBE_FAILED, logCaught } from "@/platform/observability/caught-error";
import { logger } from "@/lib/logger";
import { boundedDefaultTtl, boundedTtl } from "./ttl";
import { revealSecret } from "@/platform/kernel/secret-reveal";

/** The REST endpoint: the base URL without a trailing slash, then `path`. */
const restEndpoint = (base: string, path: string): string =>
  base.replace(/\/$/, "") + path;

/** Redis command response from Upstash REST API */
interface RedisResponse<T = unknown> {
  result: T;
  error?: string;
}

export interface RedisCacheConfig {
  /** Upstash Redis REST URL (e.g., https://xxx.upstash.io): a Secret (TASK-241) */
  url: Secret;
  /** Upstash Redis REST token: a Secret (TASK-241) */
  token: Secret;
  /** Key namespace prefix. Default: "pf:" */
  namespace?: string;
  /** Default TTL in seconds. Default: 3600 */
  defaultTTLSeconds?: number;
  /** Request timeout in ms. Default: 5000 */
  timeoutMs?: number;
}

export class RedisCacheProvider implements CacheProvider {
  readonly name = "redis";
  private readonly url: Secret;
  private readonly token: Secret;
  private readonly namespace: string;
  private readonly defaultTTLSeconds: number;
  private readonly timeoutMs: number;

  constructor(config: RedisCacheConfig) {
    if (!isSecret(config.url) || !isSecret(config.token)) {
      throw new Error(
        "RedisCacheProvider requires url and token. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN."
      );
    }
    this.url = config.url;
    this.token = config.token;
    this.namespace = config.namespace ?? "pf:";
    this.defaultTTLSeconds = boundedDefaultTtl(config.defaultTTLSeconds);
    this.timeoutMs = config.timeoutMs ?? 5000;
  }

  private prefixedKey(key: string): string {
    return `${this.namespace}${key}`;
  }

  /**
   * Execute a Redis command via Upstash REST API.
   * Uses fetch (no TCP) — works in edge/serverless.
   */
  private async execute<T = unknown>(command: string[]): Promise<RedisResponse<T>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const send = () =>
        fetchWithTimeout(
          restEndpoint(revealSecret(this.url, "upstash.cache.rest-url"), ""),
          {
            timeoutMs: 10_000,
            // Retry is the caller's: reduceCommit loops on version conflict and the effect ledger
            // owns at-most-once. A transport retrying a PATCH underneath either can double-apply a
            // committed write (ADR-028 D5, ADR-031 D7).
            maxRetries: 0,
            method: "POST",
            headers: {
              Authorization: `Bearer ${revealSecret(this.token, "upstash.cache.bearer")}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(command),
            signal: controller.signal,
          }
        );
      const response = await send();

      if (!response.ok) {
        const text = await response.text().catch(() => "unknown error");
        throw new Error(`Redis HTTP ${response.status}: ${text}`);
      }

      return (await response.json()) as RedisResponse<T>;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Execute multiple commands in a single pipeline request.
   */
  private async pipeline<T = unknown>(commands: string[][]): Promise<RedisResponse<T>[]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const send = () =>
        fetchWithTimeout(
          restEndpoint(revealSecret(this.url, "upstash.cache.rest-url"), "/pipeline"),
          {
            timeoutMs: 10_000,
            // Retry is the caller's: reduceCommit loops on version conflict and the effect ledger
            // owns at-most-once. A transport retrying a PATCH underneath either can double-apply a
            // committed write (ADR-028 D5, ADR-031 D7).
            maxRetries: 0,
            method: "POST",
            headers: {
              Authorization: `Bearer ${revealSecret(this.token, "upstash.cache.bearer")}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(commands),
            signal: controller.signal,
          }
        );
      const response = await send();

      if (!response.ok) {
        const text = await response.text().catch(() => "unknown error");
        throw new Error(`Redis pipeline HTTP ${response.status}: ${text}`);
      }

      return (await response.json()) as RedisResponse<T>[];
    } finally {
      clearTimeout(timeout);
    }
  }

  async get<T = unknown>(key: string, options?: CacheGetOptions): Promise<T | null> {
    const prefixed = this.prefixedKey(key);

    if (options?.slidingExpiry) {
      // GET + read remaining TTL, then refresh if exists
      const results = await this.pipeline([
        ["GET", prefixed],
        ["TTL", prefixed],
      ]);

      const value = results[0]?.result;
      const ttl = results[1]?.result as number;

      if (value === null || value === undefined) return null;

      // Refresh TTL if entry has one
      if (ttl > 0) {
        await this.execute(["EXPIRE", prefixed, String(ttl)]);
      }

      return this.deserialize<T>(value as string);
    }

    const response = await this.execute<string | null>(["GET", prefixed]);
    if (response.result === null || response.result === undefined) return null;

    return this.deserialize<T>(response.result);
  }

  async set<T = unknown>(
    key: string,
    value: T,
    options?: CacheSetOptions
  ): Promise<void> {
    const prefixed = this.prefixedKey(key);
    const serialized = this.serialize(value);
    const ttl = boundedTtl(options?.ttlSeconds, this.defaultTTLSeconds);

    const command: string[] = ["SET", prefixed, serialized];

    if (ttl > 0) {
      command.push("EX", String(ttl));
    }

    if (options?.onlyIfAbsent) {
      command.push("NX");
    }

    await this.execute(command);
  }

  async delete(key: string): Promise<boolean> {
    const response = await this.execute<number>(["DEL", this.prefixedKey(key)]);
    return response.result === 1;
  }

  async has(key: string): Promise<boolean> {
    const response = await this.execute<number>(["EXISTS", this.prefixedKey(key)]);
    return response.result === 1;
  }

  async clear(): Promise<void> {
    // SCAN for all keys with our namespace prefix, then DEL in batches
    let cursor = "0";
    do {
      const response = await this.execute<[string, string[]]>([
        "SCAN",
        cursor,
        "MATCH",
        `${this.namespace}*`,
        "COUNT",
        "100",
      ]);

      cursor = response.result[0];
      const keys = response.result[1];

      if (keys.length > 0) {
        await this.execute(["DEL", ...keys]);
      }
    } while (cursor !== "0");
  }

  async health(): Promise<CacheHealthStatus> {
    const start = Date.now();
    try {
      const response = await this.execute<string>(["PING"]);
      return {
        connected: response.result === "PONG",
        latencyMs: Date.now() - start,
        provider: this.name,
      };
    } catch (error) {
      logCaught(logger, "Cache ping failed", error, { provider: this.name }, "warn");
      return {
        connected: false,
        latencyMs: Date.now() - start,
        provider: this.name,
        error: PROBE_FAILED,
      };
    }
  }

  private serialize(value: unknown): string {
    return JSON.stringify(value);
  }

  private deserialize<T>(raw: string): T {
    try {
      return JSON.parse(raw) as T;
    } catch {
      // If it's not valid JSON, return as-is (plain string)
      return raw as unknown as T;
    }
  }
}
