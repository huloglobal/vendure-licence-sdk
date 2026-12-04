// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * HULO hosted services: update and security notices, HULO-curated data
 * feeds. They are part of what a licence key (or an active evaluation)
 * buys; the code itself is AGPL-3.0 and nothing here limits running,
 * studying, modifying or sharing it.
 *
 * Credentials are found per package without extra wiring: every plugin's
 * Heartbeat registers its live licence-key provider, and its
 * EvaluationClient registers its current signed evaluation token. Requests
 * carry only the plugin id, its version and that key or token; never shop
 * or shopper data.
 */

/** Base of the HULO licence server's hosted routes. */
export function hostedBaseUrl(): string {
    return (process.env.HULO_HOSTED_URL || 'https://elite.charity/licence').replace(/\/+$/, '');
}

type Provider = () => string | null | undefined;
const keyProviders = new Map<string, Provider>();
const evalProviders = new Map<string, Provider>();

export function registerLicenceKeyProvider(packageName: string, provider: Provider): void {
    keyProviders.set(packageName, provider);
}

export function registerEvalTokenProvider(packageName: string, provider: Provider): void {
    evalProviders.set(packageName, provider);
}

export interface HostedCredentials { key?: string; evalToken?: string }

/** The licence key in force, else the current evaluation token, else null. */
export function hostedCredentials(packageName: string): HostedCredentials | null {
    const safe = (p?: Provider) => { try { const v = p ? p() : null; return typeof v === 'string' && v.trim() ? v.trim() : null; } catch { return null; } };
    const key = safe(keyProviders.get(packageName));
    if (key) return { key };
    const evalToken = safe(evalProviders.get(packageName));
    return evalToken ? { evalToken } : null;
}

export function authorizationHeader(c: HostedCredentials): string {
    return c.key ? `Bearer ${c.key}` : `HuloEval ${c.evalToken}`;
}

export interface HostedResult<T> {
    /** 'ok' | 'not-modified' | 'licence-required' (no or refused credentials) | 'unavailable' (network, 5xx, 429). */
    state: 'ok' | 'not-modified' | 'licence-required' | 'unavailable';
    status: number;
    body?: T;
    etag?: string | null;
    reason?: string;
}

/**
 * One authenticated call to a hosted route with a short timeout. Never
 * throws: the caller keeps its last good data on anything but 'ok'.
 */
export async function hostedRequest<T = any>(packageName: string, path: string, opts: {
    method?: 'GET' | 'POST';
    json?: Record<string, unknown>;
    etag?: string | null;
    timeoutMs?: number;
    as?: 'json' | 'text';
    maxBytes?: number;
} = {}): Promise<HostedResult<T>> {
    const creds = hostedCredentials(packageName);
    if (!creds) return { state: 'licence-required', status: 0, reason: 'no-credentials' };
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8_000);
    try {
        const headers: Record<string, string> = {
            authorization: authorizationHeader(creds),
            'x-hulo-plugin': packageName,
            accept: opts.as === 'text' ? 'text/plain' : 'application/json',
        };
        if (opts.json) headers['content-type'] = 'application/json';
        if (opts.etag) headers['if-none-match'] = opts.etag;
        const res = await fetch(`${hostedBaseUrl()}${path}`, {
            method: opts.method || (opts.json ? 'POST' : 'GET'),
            headers,
            body: opts.json ? JSON.stringify({ plugin: packageName, ...opts.json }) : undefined,
            signal: controller.signal,
        });
        if (res.status === 304) return { state: 'not-modified', status: 304, etag: opts.etag };
        if (res.status === 401 || res.status === 403) {
            const j: any = await res.json().catch(() => null);
            return { state: 'licence-required', status: res.status, reason: String(j?.reason || 'refused') };
        }
        if (!res.ok) return { state: 'unavailable', status: res.status };
        const text = await res.text();
        if (opts.maxBytes && text.length > opts.maxBytes) return { state: 'unavailable', status: res.status, reason: 'too-large' };
        const body = (opts.as === 'text' ? text : JSON.parse(text)) as T;
        return { state: 'ok', status: res.status, body, etag: res.headers.get('etag') };
    } catch (e: any) {
        return { state: 'unavailable', status: 0, reason: e?.name === 'AbortError' ? 'timeout' : 'network' };
    } finally {
        clearTimeout(t);
    }
}

// ── AGPL section 13: where to get the Corresponding Source ─────────────

const REPOS: Record<string, string> = {
    '@huloglobal/vendure-licence-sdk': 'vendure-licence-sdk',
    '@huloglobal/vendure-plugin-business-credit': 'vendure-plugin-business-credit',
    '@huloglobal/vendure-plugin-checkout-guard': 'vendure-plugin-checkout-guard',
    '@huloglobal/vendure-plugin-email-tracking': 'vendure-plugin-email-tracking',
    '@huloglobal/vendure-plugin-fraud-prevention': 'vendure-plugin-fraud-prevention',
    '@huloglobal/vendure-plugin-geo-block': 'vendure-plugin-geo-block',
    '@huloglobal/vendure-plugin-payments': 'vendure-plugin-payments',
    '@huloglobal/vendure-plugin-quotations': 'vendure-plugin-quotations',
    '@huloglobal/vendure-plugin-review-requests': 'vendure-plugin-review-requests',
    '@huloglobal/vendure-plugin-visitor-analytics': 'vendure-plugin-visitor-analytics',
};

export interface SourceInfo {
    licence: 'AGPL-3.0-only';
    /** The exact version's source (git tag). */
    sourceUrl: string;
    repositoryUrl: string;
    licenceUrl: string;
    /** Plain-English line for the admin. */
    note: string;
}

export function sourceInfo(packageName: string, version: string): SourceInfo {
    const repo = `https://github.com/huloglobal/${REPOS[packageName] || packageName.replace(/^@huloglobal\//, '')}`;
    return {
        licence: 'AGPL-3.0-only',
        sourceUrl: `${repo}/tree/v${version}`,
        repositoryUrl: repo,
        licenceUrl: `${repo}/blob/v${version}/LICENSE`,
        note: 'Free software under the GNU AGPL-3.0. If you modify it and let others use it over a network, '
            + 'offer them your modified source (AGPL section 13).',
    };
}

/** Support covers licensed customers; asking for the key or order lets us find them. */
export const HULO_SUPPORT = {
    url: 'https://huloglobal.com/support',
    email: 'support@huloglobal.com',
    note: 'Support is for licensed customers and evaluations: please quote your licence key or order number.',
};
