/**
 * @typedef {Object} KeyValueStore
 * @property {(key: string) => Promise<string | null>} get
 * @property {(key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>} put
 * @property {(key: string) => Promise<void>} delete
 */

/**
 * @typedef {(request: Request) => Promise<Response>} AssetFetcher
 */

/**
 * @typedef {Object} SubscriptionCacheConfig
 * @property {boolean} [enabled]
 * @property {number} [ttlSeconds]
 * @property {boolean} [allowOverride]
 */

/**
 * @typedef {Object} RuntimeConfig
 * @property {number} [configTtlSeconds]
 * @property {number} [shortLinkTtlSeconds]
 * @property {SubscriptionCacheConfig} [subscriptionCache]
 */

/**
 * @typedef {Object} RuntimeBindings
 * @property {KeyValueStore | null} [kv]
 * @property {AssetFetcher | null} [assetFetcher]
 * @property {Console} [logger]
 * @property {RuntimeConfig} [config]
 */

const DEFAULTS = {
    configTtlSeconds: 60 * 60 * 24 * 30,
    subscriptionCacheEnabled: true,
    subscriptionCacheTtlSeconds: 60 * 60 * 24,
    subscriptionCacheAllowOverride: true
};

const FALSE_FLAGS = new Set(['false', '0', 'off', 'no']);

function parseFlag(value, fallback) {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }
    return !FALSE_FLAGS.has(String(value).trim().toLowerCase());
}

function parsePositiveNumber(value) {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Read subscription cache settings from environment-style bindings so every
 * runtime exposes the same variable names.
 * @param {Record<string, string | undefined>} env
 * @returns {SubscriptionCacheConfig}
 */
export function createSubscriptionCacheConfig(env = {}) {
    return {
        enabled: parseFlag(env.SUBSCRIPTION_CACHE_ENABLED, DEFAULTS.subscriptionCacheEnabled),
        ttlSeconds: parsePositiveNumber(env.SUBSCRIPTION_CACHE_TTL_SECONDS),
        allowOverride: parseFlag(env.SUBSCRIPTION_CACHE_ALLOW_OVERRIDE, DEFAULTS.subscriptionCacheAllowOverride)
    };
}

/**
 * Normalize optional runtime bindings and provide safe defaults.
 *
 * @param {RuntimeBindings | undefined} runtime
 * @returns {{ kv: KeyValueStore | null, assetFetcher: AssetFetcher | null, logger: Console, config: RuntimeConfig & { configTtlSeconds: number, shortLinkTtlSeconds: number | null, subscriptionCache: { enabled: boolean, ttlSeconds: number, allowOverride: boolean } } }}
 */
export function normalizeRuntime(runtime = {}) {
    const cacheConfig = runtime.config?.subscriptionCache ?? {};
    return {
        kv: runtime.kv ?? null,
        assetFetcher: runtime.assetFetcher ?? null,
        logger: runtime.logger ?? console,
        config: {
            configTtlSeconds: runtime.config?.configTtlSeconds ?? DEFAULTS.configTtlSeconds,
            shortLinkTtlSeconds: runtime.config?.shortLinkTtlSeconds ?? null,
            subscriptionCache: {
                enabled: cacheConfig.enabled ?? DEFAULTS.subscriptionCacheEnabled,
                ttlSeconds: cacheConfig.ttlSeconds ?? DEFAULTS.subscriptionCacheTtlSeconds,
                allowOverride: cacheConfig.allowOverride ?? DEFAULTS.subscriptionCacheAllowOverride
            }
        }
    };
}
