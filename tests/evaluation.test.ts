// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { createSign, generateKeyPairSync } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EvaluationClient, evalInstanceId, verifyEvalToken } from '../src/evaluation';
import { verifyLicence } from '../src/verify';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PKG = '@huloglobal/vendure-plugin-quotations';
const DAY = 86_400;

function token(payload: any, key = privateKey): string {
    const input = 'hulo-eval.v1.' + Buffer.from(JSON.stringify(payload)).toString('base64url');
    const s = createSign('RSA-SHA256'); s.update(input); s.end();
    return `${input}.${s.sign(key).toString('base64url')}`;
}

/** A fake licence server: answers with `make(requestBody)`. */
function serve(make: (body: any) => any) {
    const seen: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        seen.push(body);
        const out = make(body);
        if (out instanceof Error) throw out;
        return { ok: true, json: async () => out } as any;
    }));
    return seen;
}

function client(extra: any = {}) {
    return new EvaluationClient({ packageName: PKG, packageVersion: '9.9.9', endpoint: 'http://test.invalid/eval', publicKey: pubPem, ...extra });
}

const nowSec = () => Math.floor(Date.now() / 1000);
const evalAnswer = (b: any, over: any = {}) => ({
    status: 'eval',
    token: token({ typ: 'hulo-eval', plugin: PKG, site: 'shop.example.com', instanceId: evalInstanceId(), status: 'eval',
        startedAt: nowSec() - 2 * DAY, endsAt: nowSec() + 12 * DAY, iat: nowSec(), nonce: b.nonce, ...over }),
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('EvaluationClient', () => {
    it('is fail-closed before any verified answer', () => {
        expect(client().getState()).toMatchObject({ active: false, source: 'fallback' });
    });

    it('applies a verified token and reports the site and a fresh nonce', async () => {
        const seen = serve(b => evalAnswer(b));
        const c = client({ site: () => 'shop.example.com' });
        const st = await c.check();
        expect(st).toMatchObject({ active: true, daysRemaining: 12, source: 'server' });
        await c.check();
        expect(seen[0].site).toBe('shop.example.com');
        expect(seen[0].nonce).toMatch(/^[0-9a-f]{32}$/);
        expect(seen[1].nonce).not.toBe(seen[0].nonce);
    });

    it('takes the site from verifyLicence when no site option is given', async () => {
        verifyLicence({ licenceKey: '', pluginId: 'vendure-plugin-quotations', host: 'from-licence.example.com', publicKey: pubPem });
        const seen = serve(b => evalAnswer(b));
        await client().check();
        expect(seen[0].site).toBe('from-licence.example.com');
    });

    it('ignores unsigned answers (fake HULO_LICENCE_EVAL_URL)', async () => {
        serve(() => ({ status: 'eval', daysRemaining: 14, endsAt: new Date(Date.now() + 14 * DAY * 1000).toISOString() }));
        expect((await client().check()).active).toBe(false);
    });

    it('ignores tokens signed by another key, for another plugin or machine, or replayed (wrong nonce)', async () => {
        const c = client();
        serve(b => ({ token: token({ typ: 'hulo-eval', plugin: PKG, site: null, instanceId: evalInstanceId(), status: 'eval', startedAt: 0, endsAt: nowSec() + DAY, iat: nowSec(), nonce: b.nonce }, other.privateKey) }));
        expect((await c.check()).active).toBe(false);
        serve(b => evalAnswer(b, { plugin: '@huloglobal/vendure-plugin-geo-block' }));
        expect((await c.check()).active).toBe(false);
        serve(b => evalAnswer(b, { instanceId: 'f'.repeat(32) }));
        expect((await c.check()).active).toBe(false);
        let captured: any = null;
        serve(b => (captured = evalAnswer(b)));
        expect((await c.check()).active).toBe(true);
        // A later (fake) server replays the captured answer: nonce no longer matches → state unchanged, not refreshed.
        const c2 = client();
        serve(() => captured);
        expect((await c2.check()).active).toBe(false);
    });

    it('server unreachable after first contact keeps the last state — and it still ends on time', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'performance'] });
        serve(b => evalAnswer(b, { endsAt: nowSec() + 2 * DAY }));
        const c = client();
        expect((await c.check()).active).toBe(true);
        serve(() => new Error('ECONNREFUSED'));
        vi.advanceTimersByTime(1 * DAY * 1000);
        expect((await c.check())).toMatchObject({ active: true, daysRemaining: 1 });
        vi.advanceTimersByTime(1 * DAY * 1000 + 1000);
        expect((await c.check()).active).toBe(false);
    });

    it('changing the system clock does not extend the evaluation (monotonic count from the server time)', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'performance'] });
        serve(b => evalAnswer(b, { endsAt: nowSec() + 60 }));
        const c = client();
        expect((await c.check()).active).toBe(true);
        vi.advanceTimersByTime(61_000); // real time passes…
        vi.setSystemTime(new Date(Date.now() - 365 * DAY * 1000)); // …and the clock is wound back a year
        expect(c.getState().active).toBe(false);
    });

    it('an expired answer with a reason (address limit) is reported', async () => {
        serve(b => ({ ...evalAnswer(b, { status: 'expired', endsAt: nowSec(), reason: 'site-limit' }), message: 'limit reached' }));
        const st = await client().check();
        expect(st).toMatchObject({ active: false, reason: 'site-limit', message: 'limit reached', source: 'server' });
    });
});

describe('verifyEvalToken', () => {
    it('never accepts a licence JWT, and a token never verifies as a licence', () => {
        const t = token({ typ: 'hulo-eval', plugin: PKG, site: null, instanceId: 'a', status: 'eval', startedAt: 1, endsAt: 2, iat: 1 });
        expect(verifyEvalToken(t, pubPem)).not.toBeNull();
        const asLicence = verifyLicence({ licenceKey: t, pluginId: 'vendure-plugin-quotations', host: 'x', publicKey: pubPem });
        expect(asLicence.valid).toBe(false);
        expect(verifyEvalToken('a.b.c', pubPem)).toBeNull();
    });
});
