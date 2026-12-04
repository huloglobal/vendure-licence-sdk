// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    hostedCredentials, hostedRequest, registerEvalTokenProvider, registerLicenceKeyProvider, sourceInfo,
} from '../src/hosted';
import { UpdateChecker } from '../src/update-check';
import { performSelfUpdate } from '../src/self-update';

const PKG = '@huloglobal/vendure-plugin-test-hosted';

function mockFetch(handler: (url: string, init: any) => { status: number; body?: any; headers?: Record<string, string> }) {
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
        calls.push({ url, init });
        const r = handler(url, init);
        const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
        return {
            status: r.status, ok: r.status >= 200 && r.status < 300,
            headers: { get: (k: string) => (r.headers || {})[k.toLowerCase()] ?? null },
            text: async () => text, json: async () => JSON.parse(text),
        } as any;
    }));
    return calls;
}

describe('hosted credentials', () => {
    afterEach(() => { registerLicenceKeyProvider(PKG, () => null); registerEvalTokenProvider(PKG, () => null); vi.unstubAllGlobals(); });

    it('prefers the licence key, then the evaluation token, else none', () => {
        expect(hostedCredentials(PKG)).toBeNull();
        registerEvalTokenProvider(PKG, () => 'hulo-eval.v1.x.y');
        expect(hostedCredentials(PKG)).toEqual({ evalToken: 'hulo-eval.v1.x.y' });
        registerLicenceKeyProvider(PKG, () => 'a.b.c');
        expect(hostedCredentials(PKG)).toEqual({ key: 'a.b.c' });
    });

    it('sends nothing without credentials and maps server answers', async () => {
        const calls = mockFetch(() => ({ status: 200, body: { ok: true } }));
        expect((await hostedRequest(PKG, '/x')).state).toBe('licence-required');
        expect(calls).toHaveLength(0);
        registerLicenceKeyProvider(PKG, () => 'a.b.c');
        const ok = await hostedRequest(PKG, '/updates/check', { json: { version: '1.0.0' } });
        expect(ok.state).toBe('ok');
        expect(calls[0].init.headers.authorization).toBe('Bearer a.b.c');
        expect(JSON.parse(calls[0].init.body)).toEqual({ plugin: PKG, version: '1.0.0' });
        mockFetch(() => ({ status: 403, body: { error: 'licence-required', reason: 'revoked' } }));
        expect(await hostedRequest(PKG, '/x')).toMatchObject({ state: 'licence-required', reason: 'revoked' });
        mockFetch(() => ({ status: 503 }));
        expect((await hostedRequest(PKG, '/x')).state).toBe('unavailable');
        mockFetch(() => ({ status: 304 }));
        expect((await hostedRequest(PKG, '/x', { etag: '"e"' })).state).toBe('not-modified');
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
        expect((await hostedRequest(PKG, '/x')).state).toBe('unavailable');
    });
});

describe('UpdateChecker (hosted)', () => {
    beforeEach(() => { registerLicenceKeyProvider(PKG, () => null); registerEvalTokenProvider(PKG, () => null); });
    afterEach(() => vi.unstubAllGlobals());

    it('shows no version or advisory without a licence or evaluation', async () => {
        const calls = mockFetch(() => ({ status: 200, body: {} }));
        const s = await new UpdateChecker(PKG, '1.0.0').refresh();
        expect(calls).toHaveLength(0);
        expect(s).toMatchObject({ licenceRequired: true, latest: null, updateAvailable: false, security: false });
        expect(s.source.sourceUrl).toBe('https://github.com/huloglobal/vendure-plugin-test-hosted/tree/v1.0.0');
    });

    it('shows the update and security advisories for a licensed install, and keeps them through an outage', async () => {
        registerEvalTokenProvider(PKG, () => 'hulo-eval.v1.p.s');
        mockFetch(() => ({ status: 200, body: {
            ok: true, latest: '1.2.0', changelogUrl: 'https://huloglobal.com/c/',
            advisories: [{ id: 'HULO-1', severity: 'high', fixedIn: '1.1.0', summary: 'x', publishedAt: '2026-11-03' }],
        } }));
        const u = new UpdateChecker(PKG, '1.0.0');
        expect(await u.refresh()).toMatchObject({ licenceRequired: false, latest: '1.2.0', updateAvailable: true, security: true });
        mockFetch(() => ({ status: 502 }));
        expect(await u.refresh()).toMatchObject({ latest: '1.2.0', security: true });
        mockFetch(() => ({ status: 403, body: { reason: 'evaluation-ended' } }));
        expect(await u.refresh()).toMatchObject({ licenceRequired: true, latest: null, security: false });
    });

    it('the one-click updater needs a licence or evaluation; the package manager path is named', async () => {
        const r = await performSelfUpdate({ packageName: PKG, targetVersion: '1.2.0' });
        expect(r.ok).toBe(false);
        expect(r.message).toContain(`npm install ${PKG}@1.2.0`);
    });
});

describe('sourceInfo', () => {
    it('points to the exact tagged version of the known repos', () => {
        expect(sourceInfo('@huloglobal/vendure-plugin-geo-block', '0.17.0')).toMatchObject({
            licence: 'AGPL-3.0-only',
            sourceUrl: 'https://github.com/huloglobal/vendure-plugin-geo-block/tree/v0.17.0',
        });
    });
});
