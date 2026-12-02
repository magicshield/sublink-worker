import { describe, it, expect, vi, afterEach } from 'vitest';
import { createApp } from '../src/app/createApp.jsx';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';
import {
    SubscriptionCacheService,
    clampCacheTtlSeconds,
    resolveSubscriptionCacheOptions,
    DEFAULT_CACHE_TTL_SECONDS,
    MAX_CACHE_TTL_SECONDS,
    MIN_CACHE_TTL_SECONDS
} from '../src/services/subscriptionCacheService.js';
import yaml from 'js-yaml';
import { encodeBase64, decodeBase64 } from '../src/utils.js';

const VMESS_LINK = 'vmess://ew0KICAidiI6ICIyIiwNCiAgInBzIjogInRlc3QiLA0KICAiYWRkIjogIjEuMS4xLjEiLA0KICAicG9ydCI6ICI0NDMiLA0KICAiaWQiOiAiYWRkNjY2NjYtODg4OC04ODg4LTg4ODgtODg4ODg4ODg4ODg4IiwNCiAgImFpZCI6ICIwIiwNCiAgInNjeSI6ICJhdXRvIiwNCiAgIm5ldCI6ICJ3cyIsDQogICJ0eXBlIjogIm5vbmUiLA0KICAiaG9zdCI6ICIiLA0KICAicGF0aCI6ICIvIiwNCiAgInRscyI6ICJ0bHMNCn0';
const SECOND_LINK = 'ss://YWVzLTI1Ni1nY206cGFzc3dvcmQ@5.6.7.8:8388#Second';

const UPSTREAM_URL = 'https://upstream.example/api/v1/client/subscribe?token=super-secret-token';
const silentLogger = { warn() {}, error() {}, log() {}, info() {} };

const appUrl = (path, query = '') => {
    const params = new URLSearchParams({ config: UPSTREAM_URL });
    for (const [key, value] of Object.entries(query)) {
        params.append(key, value);
    }
    return `http://localhost${path}?${params.toString()}`;
};

const createTestApp = ({ kv = new MemoryKVAdapter(), config = {} } = {}) => createApp({
    kv,
    assetFetcher: null,
    logger: silentLogger,
    config
});

const mockUpstream = ({ body = VMESS_LINK, status = 200, userinfo = 'upload=1; download=2; total=3' } = {}) => {
    const fn = vi.fn(async () => ({
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(userinfo ? { 'subscription-userinfo': userinfo } : {}),
        text: async () => body
    }));
    vi.stubGlobal('fetch', fn);
    return fn;
};

const makeEntryStale = async (kv) => {
    const [key] = [...kv.store.keys()];
    const entry = JSON.parse(await kv.get(key));
    entry.fetchedAt = Date.now() - (DEFAULT_CACHE_TTL_SECONDS + 600) * 1000;
    await kv.put(key, JSON.stringify(entry), { expirationTtl: DEFAULT_CACHE_TTL_SECONDS * 2 });
    return key;
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('subscription cache', () => {
    it('serves the second request from KV without touching the upstream', async () => {
        const fetchMock = mockUpstream();
        const app = createTestApp();

        const first = await app.request(appUrl('/clash'));
        expect(first.status).toBe(200);
        expect(first.headers.get('X-Cache')).toBe('MISS');
        const firstBody = await first.text();

        const second = await app.request(appUrl('/clash'));
        expect(second.status).toBe(200);
        expect(second.headers.get('X-Cache')).toBe('HIT');
        expect(await second.text()).toBe(firstBody);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('caches for every client format, not per endpoint', async () => {
        const fetchMock = mockUpstream();
        const app = createTestApp();

        await (await app.request(appUrl('/clash'))).text();
        await (await app.request(appUrl('/singbox'))).json();
        await (await app.request(appUrl('/surge'))).text();
        await (await app.request(appUrl('/xray'))).text();

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('refetches once the entry is older than the TTL', async () => {
        const fetchMock = mockUpstream();
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });
        const url = appUrl('/clash');

        await (await app.request(url)).text();
        await makeEntryStale(kv);

        const refreshed = await app.request(url);
        expect(refreshed.status).toBe(200);
        expect(refreshed.headers.get('X-Cache')).toBe('MISS');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('serves the stale copy when the upstream refuses the request', async () => {
        const fetchMock = mockUpstream();
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });
        const url = appUrl('/clash');

        const first = await app.request(url);
        const firstBody = await first.text();
        await makeEntryStale(kv);

        fetchMock.mockImplementation(async () => ({
            ok: false,
            status: 429,
            headers: new Headers(),
            text: async () => 'too many requests'
        }));

        const stale = await app.request(url);
        expect(stale.status).toBe(200);
        expect(stale.headers.get('X-Cache')).toBe('STALE');
        expect(await stale.text()).toBe(firstBody);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reports the upstream error instead of an empty config when nothing is cached', async () => {
        const fetchMock = mockUpstream({ status: 429, userinfo: null });
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });

        const response = await app.request(appUrl('/clash'));
        expect(response.status).toBe(502);
        expect(await response.text()).toContain('429');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(kv.store.size).toBe(0);

        const retry = await app.request(appUrl('/clash'));
        expect(retry.status).toBe(502);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('keeps a working subscription when another source fails', async () => {
        const clashYaml = [
            'proxies:',
            '  - name: test',
            '    type: vmess',
            '    server: 1.1.1.1',
            '    port: 443',
            '    uuid: add66666-8888-8888-8888-888888888888',
            '    cipher: auto',
            '    alterId: 0'
        ].join('\n');
        const fetchMock = vi.fn(async (url) => {
            if (String(url).includes('broken')) {
                return { ok: false, status: 429, headers: new Headers(), text: async () => 'rate limited' };
            }
            return { ok: true, status: 200, headers: new Headers(), text: async () => clashYaml };
        });
        vi.stubGlobal('fetch', fetchMock);

        const app = createTestApp();
        const config = `${UPSTREAM_URL}\nhttps://broken.example/sub`;
        const response = await app.request(`http://localhost/clash?config=${encodeURIComponent(config)}`);

        const text = await response.text();
        expect(response.status).toBe(200);
        expect(yaml.load(text).proxies.map(proxy => proxy.name)).toContain('test');
    });

    it('keeps a working provider when another source fails and caching is off', async () => {
        const clashYaml = [
            'proxies:',
            '  - name: test',
            '    type: vmess',
            '    server: 1.1.1.1',
            '    port: 443',
            '    uuid: add66666-8888-8888-8888-888888888888',
            '    cipher: auto',
            '    alterId: 0'
        ].join('\n');
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            if (String(url).includes('broken')) {
                return { ok: false, status: 429, headers: new Headers(), text: async () => 'rate limited' };
            }
            return { ok: true, status: 200, headers: new Headers(), text: async () => clashYaml };
        }));

        const app = createTestApp();
        const config = `${UPSTREAM_URL}\nhttps://broken.example/sub`;
        const response = await app.request(`http://localhost/clash?config=${encodeURIComponent(config)}&cache=false`);

        expect(response.status).toBe(200);
        expect(await response.text()).toContain('proxy-providers');
    });

    it('bypasses the cache entirely when cache=false', async () => {
        const fetchMock = mockUpstream();
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });

        const first = await app.request(appUrl('/clash', { cache: 'false' }));
        expect(first.headers.get('X-Cache')).toBe('BYPASS');
        await first.text();
        await (await app.request(appUrl('/clash', { cache: 'false' }))).text();

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(kv.store.size).toBe(0);
    });

    it('keeps a separate entry per user agent', async () => {
        const fetchMock = mockUpstream();
        const app = createTestApp();

        await (await app.request(appUrl('/clash', { ua: 'clash.meta' }))).text();
        await (await app.request(appUrl('/clash', { ua: 'clash.meta' }))).text();
        await (await app.request(appUrl('/clash', { ua: 'sing-box/1.12' }))).text();

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('never stores the subscription URL in the KV key', async () => {
        mockUpstream();
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });

        await (await app.request(appUrl('/clash'))).text();

        const keys = [...kv.store.keys()];
        expect(keys).toHaveLength(1);
        expect(keys[0]).toMatch(/^subcache:v1:[0-9a-f]{64}$/);
        expect(keys[0]).not.toContain('super-secret-token');
        expect(keys[0]).not.toContain('upstream.example');
    });

    it('respects cache_ttl from the request', async () => {
        mockUpstream();
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });

        await (await app.request(appUrl('/clash', { cache_ttl: '120' }))).text();

        const [key] = [...kv.store.keys()];
        const stored = await kv.get(key);
        expect(stored).toBeTruthy();
        expect(JSON.parse(stored).v).toBe(1);
    });

    it('ignores request overrides when the deployment disables them', async () => {
        const fetchMock = mockUpstream();
        const app = createTestApp({
            config: { subscriptionCache: { enabled: true, ttlSeconds: 86400, allowOverride: false } }
        });

        await (await app.request(appUrl('/clash', { cache: 'false' }))).text();
        const second = await app.request(appUrl('/clash', { cache: 'false' }));
        expect(second.headers.get('X-Cache')).toBe('HIT');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('caches the xray endpoint as well', async () => {
        const fetchMock = mockUpstream({ body: [VMESS_LINK, SECOND_LINK].join('\n') });
        const app = createTestApp();

        const first = await app.request(appUrl('/xray'));
        expect(first.status).toBe(200);
        const firstBody = await first.text();

        const second = await app.request(appUrl('/xray'));
        expect(await second.text()).toBe(firstBody);
        expect(second.headers.get('X-Cache')).toBe('HIT');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(decodeBase64(firstBody)).toContain(VMESS_LINK);
        expect(decodeBase64(firstBody)).toContain(SECOND_LINK);
    });

    it('degrades to a plain passthrough without KV', async () => {
        const fetchMock = mockUpstream();
        const app = createTestApp({ kv: null });

        const first = await app.request(appUrl('/clash'));
        expect(first.status).toBe(200);
        expect(first.headers.get('X-Cache')).toBeNull();
        await first.text();
        await (await app.request(appUrl('/clash'))).text();

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('collapses concurrent misses into a single upstream request', async () => {
        const fetchMock = mockUpstream();
        const app = createTestApp();

        await Promise.all([
            app.request(appUrl('/clash')).then(r => r.text()),
            app.request(appUrl('/clash')).then(r => r.text())
        ]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('cache configuration', () => {
    it('clamps TTL values into the supported range', () => {
        expect(clampCacheTtlSeconds(1)).toBe(MIN_CACHE_TTL_SECONDS);
        expect(clampCacheTtlSeconds(86400)).toBe(86400);
        expect(clampCacheTtlSeconds(Number.MAX_SAFE_INTEGER)).toBe(MAX_CACHE_TTL_SECONDS);
        expect(clampCacheTtlSeconds('abc')).toBe(DEFAULT_CACHE_TTL_SECONDS);
        expect(clampCacheTtlSeconds(undefined)).toBe(DEFAULT_CACHE_TTL_SECONDS);
    });

    it('defaults to one day and lets the request override it', () => {
        expect(resolveSubscriptionCacheOptions({})).toEqual({ enabled: true, ttlSeconds: 86400 });
        expect(resolveSubscriptionCacheOptions({ cache: 'false' })).toEqual({ enabled: false, ttlSeconds: 86400 });
        expect(resolveSubscriptionCacheOptions({ cacheTtl: '3600' })).toEqual({ enabled: true, ttlSeconds: 3600 });
        expect(resolveSubscriptionCacheOptions({}, { enabled: false, ttlSeconds: 600 }))
            .toEqual({ enabled: false, ttlSeconds: 600 });
        expect(resolveSubscriptionCacheOptions({ cache: 'false' }, { allowOverride: false }))
            .toEqual({ enabled: true, ttlSeconds: 86400 });
    });

    it('treats the cache as unavailable without a KV store', async () => {
        const service = new SubscriptionCacheService(null);
        expect(service.enabled).toBe(false);
        const loader = vi.fn(async () => ({ content: 'x', format: 'unknown' }));
        await service.resolve(UPSTREAM_URL, 'ua', loader);
        expect(loader).toHaveBeenCalledTimes(1);
        expect(service.getCacheStatus()).toBe('BYPASS');
    });
});

const CLASH_YAML = [
    'proxies:',
    '  - name: hk-01',
    '    type: vmess',
    '    server: 1.1.1.1',
    '    port: 443',
    '    uuid: add66666-8888-8888-8888-888888888888',
    '    cipher: auto',
    '    alterId: 0',
    '  - name: jp-01',
    '    type: vmess',
    '    server: 2.2.2.2',
    '    port: 443',
    '    uuid: add66666-8888-8888-8888-888888888888',
    '    cipher: auto',
    '    alterId: 0'
].join('\n');

const proxyNames = (configText) => (yaml.load(configText).proxies || []).map(proxy => proxy.name);

describe('provider mode and the cache', () => {
    it('inlines a proxy-format subscription instead of emitting a provider', async () => {
        const fetchMock = mockUpstream({ body: CLASH_YAML });
        const app = createTestApp();

        const first = await app.request(appUrl('/clash'));
        const firstText = await first.text();
        const parsed = yaml.load(firstText);

        expect(parsed['proxy-providers']).toBeUndefined();
        expect(proxyNames(firstText)).toEqual(['hk-01', 'jp-01']);
        expect(firstText).not.toContain('upstream.example');
        expect(first.headers.get('X-Cache')).toBe('MISS');

        const second = await app.request(appUrl('/clash'));
        expect(second.headers.get('X-Cache')).toBe('HIT');
        expect(proxyNames(await second.text())).toEqual(['hk-01', 'jp-01']);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not let an inlined provider rewrite our own ports or dns', async () => {
        mockUpstream({
            body: ['mixed-port: 4567', 'allow-lan: true', 'dns:', '  enable: true', CLASH_YAML].join('\n')
        });
        const app = createTestApp();

        const parsed = yaml.load(await (await app.request(appUrl('/clash'))).text());

        expect((parsed.proxies || []).map(proxy => proxy.name)).toEqual(['hk-01', 'jp-01']);
        expect(parsed['mixed-port']).not.toBe(4567);
        expect(parsed['allow-lan']).not.toBe(true);
    });

    it('still emits proxy-providers when caching is disabled', async () => {
        mockUpstream({ body: CLASH_YAML });
        const app = createTestApp();

        const parsed = yaml.load(await (await app.request(appUrl('/clash', { cache: 'false' }))).text());
        const providers = Object.values(parsed['proxy-providers'] || {});

        expect(providers).toHaveLength(1);
        expect(providers[0].url).toBe(UPSTREAM_URL);
        expect(parsed.proxies || []).toHaveLength(0);
    });

    it('falls back to provider mode without a KV binding', async () => {
        mockUpstream({ body: CLASH_YAML });
        const app = createTestApp({ kv: null });

        const parsed = yaml.load(await (await app.request(appUrl('/clash'))).text());

        expect(Object.values(parsed['proxy-providers'])[0].url).toBe(UPSTREAM_URL);
    });

    it('also inlines provider-format content served from cache on later requests', async () => {
        mockUpstream({ body: CLASH_YAML });
        const kv = new MemoryKVAdapter();
        const app = createTestApp({ kv });

        await (await app.request(appUrl('/clash'))).text();
        await makeEntryStale(kv);

        const refreshed = await app.request(appUrl('/clash'));
        const parsed = yaml.load(await refreshed.text());

        expect(parsed['proxy-providers']).toBeUndefined();
        expect((parsed.proxies || []).map(proxy => proxy.name)).toEqual(['hk-01', 'jp-01']);
    });
});
