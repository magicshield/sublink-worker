export const DEFAULT_CACHE_TTL_SECONDS = 60 * 60 * 24;
// Cloudflare KV rejects expirationTtl below 60 seconds.
export const MIN_CACHE_TTL_SECONDS = 60;
export const MAX_CACHE_TTL_SECONDS = 60 * 60 * 24 * 30;

const KEY_PREFIX = 'subcache:v1';
const ENTRY_VERSION = 1;
// Oversized payloads only burn the KV write quota and are rarely worth caching.
const MAX_ENTRY_CHARS = 1_500_000;

// Concurrent misses inside one isolate would otherwise stampede the upstream,
// which is exactly what this cache exists to prevent.
const inFlightLoads = new Map();

export function clampCacheTtlSeconds(value, fallback = DEFAULT_CACHE_TTL_SECONDS) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return fallback;
    }
    return Math.min(Math.max(Math.round(parsed), MIN_CACHE_TTL_SECONDS), MAX_CACHE_TTL_SECONDS);
}

const DISABLED_FLAGS = new Set(['false', '0', 'off', 'no']);

/**
 * Resolve the effective cache settings for one request.
 * Request parameters win over deployment defaults unless the deployment opts out,
 * so an operator can keep upstream protection intact on a public instance.
 */
export function resolveSubscriptionCacheOptions(query = {}, defaults = {}) {
    const defaultEnabled = defaults.enabled !== false;
    const defaultTtlSeconds = clampCacheTtlSeconds(defaults.ttlSeconds);

    if (defaults.allowOverride === false) {
        return { enabled: defaultEnabled, ttlSeconds: defaultTtlSeconds };
    }

    const rawEnabled = typeof query.cache === 'string' ? query.cache.trim().toLowerCase() : query.cache;
    const enabled = rawEnabled === undefined || rawEnabled === null || rawEnabled === ''
        ? defaultEnabled
        : !DISABLED_FLAGS.has(rawEnabled);

    const rawTtl = query.cacheTtl;
    const ttlSeconds = rawTtl === undefined || rawTtl === null || rawTtl === ''
        ? defaultTtlSeconds
        : clampCacheTtlSeconds(rawTtl, defaultTtlSeconds);

    return { enabled, ttlSeconds };
}

async function sha256Hex(input) {
    const data = new TextEncoder().encode(input);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function toFetchResult(entry, url, ageSeconds) {
    return {
        content: entry.content,
        format: entry.format,
        url,
        subscriptionUserinfo: entry.subscriptionUserinfo,
        cacheAgeSeconds: ageSeconds
    };
}

/**
 * KV-backed cache for upstream subscription responses.
 *
 * Stores the raw decoded payload rather than a generated config: generated
 * output depends on rules, custom rules and client version, so caching it would
 * serve stale configs after the user edits anything.
 */
export class SubscriptionCacheService {
    constructor(kv, { enabled = true, ttlSeconds = DEFAULT_CACHE_TTL_SECONDS } = {}) {
        this.kv = kv ?? null;
        this.enabled = Boolean(this.kv) && enabled !== false;
        this.ttlSeconds = clampCacheTtlSeconds(ttlSeconds);
        this.stats = { hit: 0, miss: 0, stale: 0, bypass: 0 };
        this.lastAgeSeconds = 0;
    }

    /**
     * Build a lightweight copy of this service for one request so per-request
     * overrides never leak into other in-flight requests.
     */
    withOptions(options = {}) {
        return new SubscriptionCacheService(this.kv, {
            enabled: options.enabled ?? this.enabled,
            ttlSeconds: options.ttlSeconds ?? this.ttlSeconds
        });
    }

    getCacheStatus() {
        if (this.stats.bypass > 0) return 'BYPASS';
        if (this.stats.stale > 0) return 'STALE';
        if (this.stats.hit > 0 && this.stats.miss > 0) return 'MIX';
        if (this.stats.hit > 0) return 'HIT';
        if (this.stats.miss > 0) return 'MISS';
        return null;
    }

    getCacheAgeSeconds() {
        return this.lastAgeSeconds;
    }

    /**
     * The key must not leak the subscription URL: those carry access tokens that
     * are readable in the KV dashboard and in logs.
     */
    async buildKey(url, userAgent) {
        const digest = await sha256Hex(`${url}\n${userAgent || ''}`);
        return `${KEY_PREFIX}:${digest}`;
    }

    async resolve(url, userAgent, loader) {
        if (!this.enabled) {
            this.stats.bypass += 1;
            return loader();
        }

        let key;
        try {
            key = await this.buildKey(url, userAgent);
        } catch (error) {
            console.warn('Subscription cache key generation failed, bypassing cache:', error?.message || error);
            this.stats.bypass += 1;
            return loader();
        }

        const cached = await this.readEntry(key);
        if (cached && this.isFresh(cached)) {
            this.stats.hit += 1;
            return this.serve(cached, url);
        }

        try {
            const result = await this.loadWithDedupe(key, loader);
            this.stats.miss += 1;
            return result;
        } catch (error) {
            // Serving a stale copy beats handing the client an empty config when
            // the upstream starts rate limiting us.
            if (cached) {
                this.stats.stale += 1;
                console.warn('Upstream subscription fetch failed, serving stale cache:', error?.message || error);
                return this.serve(cached, url);
            }
            throw error;
        }
    }

    serve(entry, url) {
        const ageSeconds = Math.max(0, Math.floor((Date.now() - entry.fetchedAt) / 1000));
        this.lastAgeSeconds = Math.max(this.lastAgeSeconds, ageSeconds);
        return toFetchResult(entry, url, ageSeconds);
    }

    isFresh(entry) {
        return Date.now() - entry.fetchedAt < this.ttlSeconds * 1000;
    }

    async readEntry(key) {
        try {
            const stored = await this.kv.get(key);
            if (!stored) return null;
            const entry = JSON.parse(stored);
            if (entry?.v !== ENTRY_VERSION || typeof entry.content !== 'string') {
                return null;
            }
            return entry;
        } catch (error) {
            console.warn('Subscription cache read failed:', error?.message || error);
            return null;
        }
    }

    async writeEntry(key, result) {
        if (!result || typeof result.content !== 'string') {
            return;
        }
        const entry = {
            v: ENTRY_VERSION,
            format: result.format,
            content: result.content,
            subscriptionUserinfo: result.subscriptionUserinfo,
            fetchedAt: Date.now()
        };
        const payload = JSON.stringify(entry);
        if (payload.length > MAX_ENTRY_CHARS) {
            console.warn('Subscription cache skip: payload too large', payload.length);
            return;
        }
        try {
            // Keep the entry twice as long as it is fresh so stale-if-error has
            // something to fall back on.
            await this.kv.put(key, payload, {
                expirationTtl: Math.min(this.ttlSeconds * 2, MAX_CACHE_TTL_SECONDS)
            });
        } catch (error) {
            console.warn('Subscription cache write failed:', error?.message || error);
        }
    }

    loadWithDedupe(key, loader) {
        const existing = inFlightLoads.get(key);
        if (existing) {
            return existing;
        }
        const load = (async () => {
            const result = await loader();
            await this.writeEntry(key, result);
            return { ...result, cacheAgeSeconds: 0 };
        })();
        inFlightLoads.set(key, load);
        return load.finally(() => {
            if (inFlightLoads.get(key) === load) {
                inFlightLoads.delete(key);
            }
        });
    }
}
