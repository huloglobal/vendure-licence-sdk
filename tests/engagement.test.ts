// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, it, expect, vi } from 'vitest';
import { PluginPrefs, composeDigest, emailLayout, formatStat, licenceLifecycleNotice, WeeklyDigest } from '../src/engagement';
import { Heartbeat } from '../src/heartbeat';
import { createDbAdapter } from '../src/sql-dialect';

vi.mock('@vendure/core', () => ({ Logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

/** In-memory stand-in for hulo_plugin_prefs with MySQL-ish affectedRows. */
function memoryPrefs() {
    const rows = new Map<string, string>();
    const k = (p: string, key: string) => `${p}|${key}`;
    const query = vi.fn(async (sql: string, params: any[] = []) => {
        if (/CREATE TABLE/i.test(sql)) return [];
        if (/^SELECT prefValue FROM/i.test(sql)) return rows.has(k(params[0], params[1])) ? [{ prefValue: rows.get(k(params[0], params[1])) }] : [];
        if (/^SELECT prefKey, prefValue/i.test(sql)) return [...rows.entries()].filter(([key]) => key.startsWith(params[0] + '|')).map(([key, v]) => ({ prefKey: key.split('|')[1], prefValue: v }));
        if (/^INSERT IGNORE/i.test(sql)) { if (rows.has(k(params[0], params[1]))) return { affectedRows: 0 }; rows.set(k(params[0], params[1]), params[2]); return { affectedRows: 1 }; }
        if (/^INSERT INTO/i.test(sql)) { rows.set(k(params[0], params[1]), params[2]); return { affectedRows: 1 }; }
        if (/^UPDATE hulo_plugin_prefs SET prefValue = \?,.* AND prefValue = \?/i.test(sql)) {
            const key = k(params[1], params[2]);
            if (rows.get(key) !== params[3]) return { affectedRows: 0 };
            rows.set(key, params[0]); return { affectedRows: 1 };
        }
        if (/^DELETE/i.test(sql)) {
            if (params.length > 2 && rows.get(k(params[0], params[1])) !== params[2]) return { affectedRows: 0 };
            return { affectedRows: rows.delete(k(params[0], params[1])) ? 1 : 0 };
        }
        throw new Error('unexpected sql: ' + sql);
    });
    return { query, rows };
}

const baseInput = () => ({
    pluginName: 'Fraud Prevention', shortId: 'vendure-plugin-fraud-prevention',
    periodStart: new Date('2026-10-05T08:00:00Z'), periodEnd: new Date('2026-10-12T08:00:00Z'),
    stats: [
        { key: 'ordersHeld', label: 'risky orders held for review', value: 7, previous: 4 },
        { key: 'riskyValuePence', label: 'of risky orders intercepted', value: 123456, previous: 200000, format: 'pence' as const },
        { key: 'zero', label: 'never shown', value: 0 },
    ],
    tier: 'paid' as const,
    tips: [{ title: 'Turn on enforce mode', body: 'Monitor mode only logs.', url: 'https://shop.test/admin/extensions/fraud-prevention' }],
    adminUrl: 'https://shop.test/admin/extensions/fraud-prevention',
});

describe('composeDigest', () => {
    it('renders headline stats with deltas, hides zeros and escapes html', () => {
        const m = composeDigest({ ...baseInput(), storeName: 'A & B <Ltd>' });
        expect(m.subject).toBe('Fraud Prevention: 7 risky orders held for review last week');
        expect(m.text).toContain('7 risky orders held for review (▲ 75% vs previous week)');
        expect(m.text).toContain('£1,234.56 of risky orders intercepted (▼ 38% vs previous week)');
        expect(m.text).not.toContain('never shown');
        expect(m.html).toContain('A &amp; B &lt;Ltd&gt;');
        expect(m.html).toContain('Turn on enforce mode');
        expect(m.text).toContain('Weekly report');
    });
    it('shows the premium block and buy link for trial and free tiers only', () => {
        const paid = composeDigest(baseInput());
        expect(paid.text).not.toContain('elite.charity/licence/buy');
        const free = composeDigest({ ...baseInput(), tier: 'free', premiumFeatures: ['Enforce mode', 'Threat feeds'] });
        expect(free.text).toContain('Switch on with a licence:');
        expect(free.text).toContain('https://elite.charity/licence/buy/vendure-plugin-fraud-prevention');
        expect(free.html).toContain('Get a licence');
    });
    it('falls back to a quiet-week subject when nothing happened', () => {
        const m = composeDigest({ ...baseInput(), stats: [{ key: 'x', label: 'x', value: 0 }] });
        expect(m.subject).toBe('Fraud Prevention: your weekly report');
        expect(m.text).toContain('was quiet last week');
    });

    it('uses the shared e-mail design: card, accent bar, inline styles only, sign-off', () => {
        const m = composeDigest({ ...baseInput(), storeName: 'Shop & Co', accentColor: '#ff0000' });
        expect(m.html).toContain('max-width:600px');
        expect(m.html).toContain('border:1px solid #e5e7eb;border-radius:10px');
        expect(m.html).toContain('background-color:#f3f4f6');
        expect(m.html).toContain('border-bottom:3px solid #ff0000');
        expect(m.html).toContain('Shop &amp; Co');
        expect(m.html).not.toMatch(/<style/i);
        expect(m.html).toContain('Kind regards,');
        expect(m.text).toContain('Kind regards,');
    });

    it('ignores a non-hex accent colour and a non-https logo', () => {
        const m = composeDigest({ ...baseInput(), accentColor: 'red;background:url(x)', logoUrl: 'javascript:alert(1)' });
        expect(m.html).toContain('border-bottom:3px solid #155dfc');
        expect(m.html).not.toContain('javascript:');
        const withLogo = composeDigest({ ...baseInput(), logoUrl: 'https://shop.test/logo.png' });
        expect(withLogo.html).toContain('<img src="https://shop.test/logo.png"');
        expect(withLogo.html).toContain('width="140"');
    });

    it('formats money stats in their own currency (GBP by default)', () => {
        expect(formatStat({ key: 'a', label: 'a', value: 123456, format: 'pence' })).toBe('£1,234.56');
        expect(formatStat({ key: 'a', label: 'a', value: 123456, format: 'pence', currency: 'EUR' })).toBe('€1,234.56');
        expect(formatStat({ key: 'a', label: 'a', value: 500, format: 'pence', currency: 'bad' })).toBe('£5.00');
    });

    it('emailLayout escapes the brand name and footer is optional', () => {
        const html = emailLayout({ title: 'T', brandName: '<b>X</b>', bodyHtml: '<p>hi</p>' });
        expect(html).toContain('&lt;b&gt;X&lt;/b&gt;');
        expect(html).not.toContain('background-color:#f9fafb;border-top');
    });
});

describe('licenceLifecycleNotice', () => {
    const now = new Date('2026-10-12T00:00:00Z');
    const lic = (o: any) => ({ plan: 'monthly', customer: 'a@b.c', expiresAt: null, trialEndsAt: null, master: false, jti: 'x', ...o });
    it('warns in the last 7 days of a card-backed trial', () => {
        const n = licenceLifecycleNotice(lic({ trialEndsAt: '2026-10-15T00:00:00Z' }), null, 'p', now);
        expect(n?.kind).toBe('trial-ending'); expect(n?.daysLeft).toBe(3);
    });
    it('is silent for a healthy subscription and for lifetime/master keys', () => {
        expect(licenceLifecycleNotice(lic({ expiresAt: '2027-01-01T00:00:00Z' }), null, 'p', now)).toBeNull();
        expect(licenceLifecycleNotice(lic({ plan: 'lifetime', expiresAt: '2026-10-13T00:00:00Z' }), null, 'p', now)).toBeNull();
        expect(licenceLifecycleNotice(lic({ master: true, expiresAt: '2026-10-13T00:00:00Z' }), null, 'p', now)).toBeNull();
    });
    it('warns when a key expires within 14 days, and on evaluation end', () => {
        expect(licenceLifecycleNotice(lic({ expiresAt: '2026-10-20T00:00:00Z' }), null, 'p', now)?.kind).toBe('key-expiring');
        expect(licenceLifecycleNotice(null, { active: true, daysRemaining: 2, endsAt: null, source: 'server' }, 'p', now)?.kind).toBe('eval-ending');
        expect(licenceLifecycleNotice(null, { active: false, daysRemaining: 0, endsAt: null, source: 'server' }, 'p', now)?.kind).toBe('eval-ended');
        expect(licenceLifecycleNotice(null, { active: false, daysRemaining: null, endsAt: null, source: 'fallback' }, 'p', now)).toBeNull();
    });
});

describe('PluginPrefs + WeeklyDigest', () => {
    const mk = (send = vi.fn(async () => undefined), extra: any = {}) => {
        const { query, rows } = memoryPrefs();
        const prefs = new PluginPrefs(query, 'vendure-plugin-geo-block');
        const collect = vi.fn(async () => ({ stats: [{ key: 'requestsBlocked', label: 'unwanted requests blocked', value: 12 }], tier: 'paid' as const }));
        const d = new WeeklyDigest({ pluginId: 'vendure-plugin-geo-block', pluginName: 'Geo Block', prefs, collect, send, defaultRecipient: () => 'owner@shop.test', ...extra });
        return { d, prefs, rows, send, collect };
    };
    it('round-trips settings and validates the recipient', async () => {
        const { d } = mk();
        expect((await d.settings()).recipient).toBeNull();
        expect((await d.settings()).defaultRecipient).toBe('owner@shop.test');
        await expect(d.updateSettings({ recipient: 'nope' })).rejects.toThrow('valid email');
        const s = await d.updateSettings({ recipient: 'Me@Shop.Test', enabled: false });
        expect(s.recipient).toBe('me@shop.test'); expect(s.enabled).toBe(false); expect(s.nextDueAt).toBeNull();
    });
    it('sends once on the first due tick, never twice in the same week, and retries after a failure', async () => {
        const monday = new Date('2026-10-12T09:00:00'); // local Monday 09:00
        const { d, send, rows } = mk();
        expect(await d.tick(monday)).toBe(true);
        expect(send).toHaveBeenCalledWith('owner@shop.test', expect.objectContaining({ subject: expect.stringContaining('12 unwanted requests blocked') }));
        expect(await d.tick(new Date(monday.getTime() + 3_600_000))).toBe(false);
        expect(await d.tick(new Date(monday.getTime() + 3 * 86_400_000))).toBe(false);
        expect(await d.tick(new Date(monday.getTime() + 7 * 86_400_000))).toBe(true);
        expect(send).toHaveBeenCalledTimes(2);
        // Failure gives the clock back.
        send.mockRejectedValueOnce(new Error('smtp down'));
        const t3 = new Date(monday.getTime() + 14 * 86_400_000);
        expect(await d.tick(t3)).toBe(false);
        expect(rows.get('vendure-plugin-geo-block|digest.lastSentAt')).toBe(new Date(monday.getTime() + 7 * 86_400_000).toISOString());
        expect(await d.tick(new Date(t3.getTime() + 3_600_000))).toBe(true);
    });
    it('retries after the very first weekly send fails (no lastSentAt yet)', async () => {
        const monday = new Date('2026-10-12T09:00:00');
        const send = vi.fn(async () => undefined);
        send.mockRejectedValueOnce(new Error('smtp down'));
        const { d, rows } = mk(send);
        expect(await d.tick(monday)).toBe(false);
        expect(rows.has('vendure-plugin-geo-block|digest.lastSentAt')).toBe(false);
        expect(await d.tick(new Date(monday.getTime() + 3_600_000))).toBe(true);
        expect(send).toHaveBeenCalledTimes(2);
    });
    it('does nothing when disabled or without any recipient', async () => {
        const monday = new Date('2026-10-12T09:00:00');
        const a = mk(); await a.prefs.set('digest.enabled', 'off');
        expect(await a.d.tick(monday)).toBe(false);
        const b = mk(vi.fn(async () => undefined), { defaultRecipient: () => null });
        expect(await b.d.tick(monday)).toBe(false);
        expect((await b.d.sendNow()).reason).toBe('no-recipient');
    });
    it('sendNow previews and delivers without moving the weekly clock', async () => {
        const { d, send, rows } = mk();
        const r = await d.sendNow('test@shop.test');
        expect(r.sent).toBe(true); expect(r.to).toBe('test@shop.test'); expect(r.preview.subject).toContain('Geo Block');
        expect(send).toHaveBeenCalledTimes(1);
        expect(rows.has('vendure-plugin-geo-block|digest.lastSentAt')).toBe(false);
    });
});

/**
 * hulo_plugin_prefs behind the real SDK adapter, with a connection that
 * answers like TypeORM's Postgres driver: UPDATE and DELETE come back as
 * `[rows, rowCount]`, every other statement as its rows only, so an INSERT
 * without RETURNING is always `[]`.
 */
function postgresPrefs() {
    const rows = new Map<string, string>();
    const k = (p: string, key: string) => `${p}|${key}`;
    const query = vi.fn(async (sql: string, params: any[] = []) => {
        if (/^SELECT prefValue FROM hulo_plugin_prefs WHERE pluginId = \$1 AND prefKey = \$2$/.test(sql)) {
            return rows.has(k(params[0], params[1])) ? [{ prefvalue: rows.get(k(params[0], params[1])) }] : [];
        }
        if (/^SELECT prefKey, prefValue FROM hulo_plugin_prefs WHERE pluginId = \$1$/.test(sql)) {
            return [...rows.entries()].filter(([key]) => key.startsWith(params[0] + '|')).map(([key, v]) => ({ prefkey: key.split('|')[1], prefvalue: v }));
        }
        if (/^INSERT INTO hulo_plugin_prefs .* ON CONFLICT DO NOTHING( RETURNING 1)?$/.test(sql)) {
            const inserted = !rows.has(k(params[0], params[1]));
            if (inserted) rows.set(k(params[0], params[1]), params[2]);
            return / RETURNING 1$/.test(sql) && inserted ? [{ '?column?': 1 }] : [];
        }
        if (/^UPDATE hulo_plugin_prefs SET prefValue = \$1, updatedAt = NOW\(\) WHERE pluginId = \$2 AND prefKey = \$3 AND prefValue = \$4$/.test(sql)) {
            const key = k(params[1], params[2]);
            if (rows.get(key) !== params[3]) return [[], 0];
            rows.set(key, params[0]); return [[], 1];
        }
        if (/^DELETE FROM hulo_plugin_prefs WHERE pluginId = \$1 AND prefKey = \$2 AND prefValue = \$3$/.test(sql)) {
            if (rows.get(k(params[0], params[1])) !== params[2]) return [[], 0];
            rows.delete(k(params[0], params[1])); return [[], 1];
        }
        throw new Error('unexpected sql: ' + sql);
    });
    const db = createDbAdapter({ options: { type: 'postgres' }, query });
    return { query: (sql: string, params?: any[], opts?: any) => db.query(sql, params, opts), rows };
}

describe('PluginPrefs + WeeklyDigest on Postgres', () => {
    it('a first compare-and-set wins once (the INSERT is counted, not read as "another worker won")', async () => {
        const { query, rows } = postgresPrefs();
        const prefs = new PluginPrefs(query, 'vendure-plugin-quotations');
        expect(await prefs.cas('digest.lastSentAt', null, '2026-10-12T08:00:00.000Z')).toBe(true);
        expect(await prefs.cas('digest.lastSentAt', null, '2026-10-12T08:05:00.000Z')).toBe(false);
        expect(rows.get('vendure-plugin-quotations|digest.lastSentAt')).toBe('2026-10-12T08:00:00.000Z');
        expect(await prefs.cas('digest.lastSentAt', '2026-10-12T08:00:00.000Z', '2026-10-19T08:00:00.000Z')).toBe(true);
        expect(await prefs.casDelete('digest.lastSentAt', 'not-the-value')).toBe(false);
        expect(await prefs.casDelete('digest.lastSentAt', '2026-10-19T08:00:00.000Z')).toBe(true);
    });
    it('sends the very first weekly report on its first due tick, and only once', async () => {
        const monday = new Date('2026-10-12T09:00:00');
        const { query } = postgresPrefs();
        const prefs = new PluginPrefs(query, 'vendure-plugin-quotations');
        const send = vi.fn(async () => undefined);
        const collect = vi.fn(async () => ({ stats: [{ key: 'quotesSent', label: 'quotes sent', value: 3 }], tier: 'paid' as const }));
        const d = new WeeklyDigest({ pluginId: 'vendure-plugin-quotations', pluginName: 'Quotations', prefs, collect, send, defaultRecipient: () => 'owner@shop.test' });
        expect(await d.tick(monday)).toBe(true);
        expect(await d.tick(new Date(monday.getTime() + 3_600_000))).toBe(false);
        expect(send).toHaveBeenCalledTimes(1);
    });
});

describe('Heartbeat stats', () => {
    it('includes sanitised usage numbers in the ping body', async () => {
        const fetchMock = vi.fn(async () => ({ ok: true }));
        (globalThis as any).fetch = fetchMock;
        const hb = new Heartbeat({ packageName: '@huloglobal/vendure-plugin-geo-block', packageVersion: '1.0.0', publicKeyFingerprint: 'abc' });
        hb.setStatsProvider(() => ({ requestsBlocked: 12.6, 'bad key!': 1, nan: NaN, str: 'x' as any }));
        await hb.pingNow();
        const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
        expect(body.stats).toEqual({ requestsBlocked: 13 });
        expect(body.jti).toBe('unlicensed');
    });
    it('reports the key in force after admin activation and via a live provider', async () => {
        const fetchMock = vi.fn(async () => ({ ok: true }));
        (globalThis as any).fetch = fetchMock;
        const jwt = (jti: string) => 'eyJ.' + Buffer.from(JSON.stringify({ jti })).toString('base64url') + '.sig';
        let live: string | null = null;
        const hb = new Heartbeat({ packageName: 'p', packageVersion: '1', publicKeyFingerprint: 'abc', licenceKeyProvider: () => live });
        expect(hb.currentJti()).toBe('unlicensed');
        hb.setLicenceKey(jwt('from-admin'));
        expect(hb.currentJti()).toBe('from-admin');
        live = jwt('live-one');
        expect(hb.currentJti()).toBe('live-one');
        await hb.pingNow();
        expect(JSON.parse((fetchMock.mock.calls[0] as any)[1].body).jti).toBe('live-one');
        live = null; hb.setLicenceKey(null);
        expect(hb.currentJti()).toBe('unlicensed');
    });
});
