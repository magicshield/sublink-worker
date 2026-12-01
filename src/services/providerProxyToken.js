import { encodeBase64, decodeBase64 } from '../utils.js';

const TOKEN_VERSION = 1;
const MAX_URL_LENGTH = 2048;
const MAX_USER_AGENT_LENGTH = 256;
const SUPPORTED_FORMATS = new Set(['clash', 'singbox', 'surge', 'unknown']);

const PROVIDER_CONTENT_TYPES = {
    clash: 'text/yaml; charset=utf-8',
    singbox: 'application/json; charset=utf-8',
    surge: 'text/plain; charset=utf-8',
    unknown: 'text/plain; charset=utf-8'
};

/**
 * Content type the proxied provider payload must be served with, so clients
 * parse it the same way they parsed the upstream URL directly.
 */
export function getProviderContentType(format) {
    return PROVIDER_CONTENT_TYPES[format] || PROVIDER_CONTENT_TYPES.unknown;
}

function toBase64Url(value) {
    return encodeBase64(value)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function fromBase64Url(token) {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    return decodeBase64(padded);
}

function isHttpUrl(value) {
    return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/**
 * Pack an upstream subscription reference into a URL-safe token.
 *
 * The token carries the upstream URL (which usually holds an access token),
 * so it is base64url encoded rather than signed: anyone holding the generated
 * config could already read the raw URL, and base64 keeps it out of casual
 * view and safe inside a URL path. Returns null when the reference cannot be
 * proxied, so callers can fall back to the upstream URL.
 */
export function encodeProviderToken({ url, userAgent = '', ttlSeconds = null, format = 'unknown' } = {}) {
    if (!isHttpUrl(url) || url.length > MAX_URL_LENGTH) {
        return null;
    }
    const payload = {
        v: TOKEN_VERSION,
        u: url,
        a: typeof userAgent === 'string' ? userAgent.slice(0, MAX_USER_AGENT_LENGTH) : '',
        t: Number.isFinite(Number(ttlSeconds)) && Number(ttlSeconds) > 0 ? Math.round(Number(ttlSeconds)) : null,
        f: SUPPORTED_FORMATS.has(format) ? format : 'unknown'
    };
    try {
        return toBase64Url(JSON.stringify(payload));
    } catch (error) {
        console.warn('Provider token encoding failed:', error?.message || error);
        return null;
    }
}

/**
 * Decode a token produced by encodeProviderToken. Returns null for anything
 * malformed so the route can answer 400 instead of fetching arbitrary input.
 */
export function decodeProviderToken(token) {
    if (typeof token !== 'string' || token === '' || token.length > MAX_URL_LENGTH * 2) {
        return null;
    }
    let payload;
    try {
        payload = JSON.parse(fromBase64Url(token));
    } catch (_) {
        return null;
    }
    if (!payload || payload.v !== TOKEN_VERSION || !isHttpUrl(payload.u) || payload.u.length > MAX_URL_LENGTH) {
        return null;
    }
    const ttlSeconds = Number.isFinite(Number(payload.t)) && Number(payload.t) > 0
        ? Math.round(Number(payload.t))
        : null;
    return {
        url: payload.u,
        userAgent: typeof payload.a === 'string' ? payload.a.slice(0, MAX_USER_AGENT_LENGTH) : '',
        ttlSeconds,
        format: SUPPORTED_FORMATS.has(payload.f) ? payload.f : 'unknown'
    };
}
