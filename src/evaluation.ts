// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Server-anchored evaluation ("full-featured trial") for unlicensed
 * installs.
 *
 * Without a licence key a plugin registers this install with the HULO
 * licence server and receives an evaluation clock: N days (default 14)
 * of the FULL feature set, after which the plugin drops to its free tier.
 *
 * Since 0.15.8 (2026-12-02) the evaluation belongs to the SITE, not the
 * machine: the client reports the shop host it serves (the `site` option,
 * else the host the plugin verified its licence for), and the server keys
 * the evaluation on that host — or, for localhost / private / tunnel hosts,
 * on the install's public address network — so a new container hostname,
 * database or reinstall joins the ORIGINAL evaluation, and expired stays
 * expired. The server answers with a signed token (RS256 with the HULO
 * licence key, bound to a fresh nonce from this request), and the client
 * only ever grants premium from a verified token:
 *
 *   - fail-closed: no premium before the first verified answer (no local
 *     fallback on Vendure — the server is authoritative);
 *   - the end is counted on a monotonic clock from the server's issue time,
 *     so changing the system clock changes nothing, and a server outage
 *     keeps the last known state until its end — never a fresh one;
 *   - answers from anywhere else (a fake HULO_LICENCE_EVAL_URL, a replayed
 *     old answer) don't verify and are ignored.
 *
 * Privacy: the instance id is a SHA-256 of hostname+platform; the site is
 * the shop's public host name. No emails, no personal data.
 */
import { createHash, createVerify, randomBytes } from 'crypto';
import { hostname, platform } from 'os';
import { Logger } from '@vendure/core';
import { registerEvalTokenProvider } from './hosted';

const loggerCtx = 'HuloLicence';

const DEFAULT_ENDPOINT = process.env.HULO_LICENCE_EVAL_URL
    || 'https://elite.charity/licence/eval/register';

/** HULO licence-server public key (same key the plugins verify licences with). */
export const HULO_EVAL_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoLmNM5UljRqe71drM6lR
Ba5vXrLOcV3GAHkYvnVFQSqdE0avrge/jsD7WdA6x8qQFNRugxQcxDJa2l0+C+BH
SbU9TimGwhA1yusHHfuz9LAXks5IQ48+2e6Pulh7iThXPJUnIKqKZUN5HhL79aaK
vrZKIgSfVhwE5PMPXWZ+Ij5IRf74PLIUn1Er75qhBXlDJ4vF8y8/3owURNC1XiUB
DGElwV/LYNoqAQei4oixe4EAxPGvFi11pgHiGuRxuWckA88y6ZHLt6urfAY9sCkj
kF+2dc2yS3j7lD+SYAaV5LQYYjePP1CYvxCZ7HHRKqthHopxY1hsK2tBtni3f7/c
UwIDAQAB
-----END PUBLIC KEY-----`;

const TOKEN_PREFIX = 'hulo-eval.v1.';
const DAY_MS = 86_400_000;

export interface EvaluationState {
    /** True while the full feature set should stay enabled. */
    active: boolean;
    /** Whole days remaining, or null when unknown (no verified answer yet). */
    daysRemaining: number | null;
    /** ISO date the evaluation ends, when known. */
    endsAt: string | null;
    /** 'server' once a verified server answer has been applied, else 'fallback'. */
    source: 'server' | 'fallback';
    /** Why no evaluation was granted (e.g. 'site-limit'), when the server said so. */
    reason?: string;
    /** Server's explanation for `reason`, for the admin banner. */
    message?: string;
}

/** Optional anonymous usage aggregates (numbers only) included with the
 *  daily registration ping — e.g. {invitesSent: 34}. The licence server
 *  uses them to personalise the reminder emails the admin opted into.
 *  Never include personal data. */
export type EvalStatsProvider = () => Promise<Record<string, number>> | Record<string, number>;

export interface EvaluationClientOptions {
    /** Full npm package name, e.g. "@huloglobal/vendure-plugin-x". */
    packageName: string;
    packageVersion: string;
    /** The shop host this install serves (e.g. the plugin's publicBaseUrl
     *  host). Defaults to the host the plugin verified its licence for. */
    site?: string | null | (() => string | null | undefined);
    /** Override the register endpoint (tests / self-hosted). */
    endpoint?: string;
    /** Override the token-verification key (tests). */
    publicKey?: string;
    /** Re-poll period. Default 24h, minimum 1h. */
    intervalMs?: number;
}

/** Stable, non-reversible identifier for this host. */
export function evalInstanceId(): string {
    return createHash('sha256')
        .update(hostname() + '|' + platform())
        .digest('hex')
        .slice(0, 32);
}

// Host each plugin last verified its licence for (verifyLicence records it),
// so the evaluation can report the site without every plugin wiring it.
const siteHints = new Map<string, string>();

/** @internal Called by verifyLicence with the host it checked. */
export function noteEvaluationSite(pluginId: string, host: string | null | undefined): void {
    const h = String(host || '').trim();
    if (pluginId && h) siteHints.set(shortId(pluginId), h.slice(0, 255));
}

interface TokenPayload {
    typ: string; plugin: string; site: string | null; instanceId: string;
    status: 'eval' | 'expired'; startedAt: number; endsAt: number; iat: number;
    nonce?: string; reason?: string;
}

/** Verify a `hulo-eval.v1.<payload>.<sig>` token; null when anything is off. */
export function verifyEvalToken(token: unknown, publicKey: string): TokenPayload | null {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX) || token.length > 4096) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= TOKEN_PREFIX.length) return null;
    const input = token.slice(0, dot);
    try {
        const v = createVerify('RSA-SHA256');
        v.update(input);
        v.end();
        if (!v.verify(publicKey, Buffer.from(token.slice(dot + 1), 'base64url'))) return null;
        const p = JSON.parse(Buffer.from(input.slice(TOKEN_PREFIX.length), 'base64url').toString('utf8'));
        if (!p || p.typ !== 'hulo-eval' || (p.status !== 'eval' && p.status !== 'expired')) return null;
        if (![p.startedAt, p.endsAt, p.iat].every(n => typeof n === 'number' && isFinite(n))) return null;
        return p as TokenPayload;
    } catch {
        return null;
    }
}

export class EvaluationClient {
    private readonly opts: EvaluationClientOptions;
    // Fail-closed: premium is only ever granted by a verified server token.
    private token: TokenPayload | null = null;
    /** The verified token as received (presented to the hosted services while active). */
    private rawToken: string | null = null;
    /** performance.now() when the token arrived (monotonic; ignores clock changes). */
    private tokenMono = 0;
    private message: string | undefined;
    private timer: NodeJS.Timeout | null = null;
    private bootTimer: NodeJS.Timeout | null = null;
    private lastWarnDay: number | null = null;
    private statsProvider: EvalStatsProvider | null = null;

    constructor(opts: EvaluationClientOptions) {
        this.opts = opts;
        registerEvalTokenProvider(opts.packageName, () => this.getToken());
    }

    /** The signed evaluation token while the evaluation is active, else null. */
    getToken(): string | null {
        return this.rawToken && this.getState().active ? this.rawToken : null;
    }

    getState(): EvaluationState {
        const t = this.token;
        if (!t) return { active: false, daysRemaining: null, endsAt: null, source: 'fallback' };
        // Server time now = the token's issue time + monotonic time since it arrived.
        const serverNow = t.iat * 1000 + Math.max(0, performance.now() - this.tokenMono);
        const left = t.endsAt * 1000 - serverNow;
        const active = t.status === 'eval' && left > 0;
        return {
            active,
            daysRemaining: Math.max(0, Math.ceil(left / DAY_MS)),
            endsAt: new Date(t.endsAt * 1000).toISOString(),
            source: 'server',
            ...(t.reason ? { reason: t.reason } : {}),
            ...(this.message ? { message: this.message } : {}),
        };
    }

    /** The instance id this client registers under (also used by the
     *  admin-UI "remind me" lead capture so server records join up). */
    getInstanceId(): string {
        return evalInstanceId();
    }

    /** The site this install reports (normalised by the server). */
    getSite(): string | null {
        const s = typeof this.opts.site === 'function' ? this.opts.site() : this.opts.site;
        const v = String(s || siteHints.get(shortId(this.opts.packageName)) || '').trim();
        return v ? v.slice(0, 255) : null;
    }

    /** Install the stats provider after boot (the client is created at
     *  plugin init, before services exist). */
    setStatsProvider(fn: EvalStatsProvider): void {
        this.statsProvider = fn;
    }

    start(): void {
        if (this.timer) return;
        // First check shortly after boot; then daily.
        this.bootTimer = setTimeout(() => this.check().catch(() => undefined), 15_000);
        if (typeof this.bootTimer.unref === 'function') this.bootTimer.unref();
        const interval = Math.max(60 * 60 * 1000, this.opts.intervalMs ?? 24 * 60 * 60 * 1000);
        this.timer = setInterval(() => this.check().catch(() => undefined), interval);
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    stop(): void {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null; }
    }

    /** Exposed for tests; normally driven by the internal timer. */
    async check(): Promise<EvaluationState> {
        const url = this.opts.endpoint || DEFAULT_ENDPOINT;
        const nonce = randomBytes(16).toString('hex');
        try {
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), 8_000);
            let stats: Record<string, number> | undefined;
            if (this.statsProvider) {
                try { stats = await this.statsProvider(); } catch { /* stats are best-effort */ }
            }
            const site = this.getSite();
            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    plugin: this.opts.packageName,
                    version: this.opts.packageVersion,
                    instanceId: evalInstanceId(),
                    nonce,
                    ...(site ? { site } : {}),
                    ts: Math.floor(Date.now() / 1000),
                    ...(stats ? { stats } : {}),
                }),
                signal: controller.signal,
            });
            clearTimeout(t);
            if (resp && resp.ok) {
                const j: any = await resp.json().catch(() => null);
                const p = j ? verifyEvalToken(j.token, this.opts.publicKey || HULO_EVAL_PUBLIC_KEY) : null;
                // Only a token for this plugin, this machine and THIS request counts.
                if (p && p.plugin === this.opts.packageName && p.instanceId === evalInstanceId() && p.nonce === nonce) {
                    this.token = p;
                    this.rawToken = String(j.token);
                    this.tokenMono = performance.now();
                    this.message = typeof j.message === 'string' ? j.message.slice(0, 500) : undefined;
                    this.logProgress();
                }
            }
        } catch {
            // Unreachable → keep the last verified state (it still runs out on time). Never throw.
        }
        return this.getState();
    }

    /** Low-noise nudges in the host's server log: one line per day at
     *  most, only in the final 3 days and after expiry. */
    private logProgress(): void {
        const st = this.getState();
        const d = st.daysRemaining;
        const today = Math.floor(Date.now() / 86_400_000);
        if (this.lastWarnDay === today) return;
        if (!st.active) {
            this.lastWarnDay = today;
            Logger.warn(
                `${this.opts.packageName}: ${st.message || 'evaluation period has ended — now running in the free tier.'} ` +
                `Keep the full feature set: https://elite.charity/licence/buy/${shortId(this.opts.packageName)}`,
                loggerCtx,
            );
        } else if (typeof d === 'number' && d <= 3) {
            this.lastWarnDay = today;
            Logger.warn(
                `${this.opts.packageName}: ${d} day${d === 1 ? '' : 's'} left of the full-featured evaluation. ` +
                `After that the plugin drops to the free tier. https://elite.charity/licence/buy/${shortId(this.opts.packageName)}`,
                loggerCtx,
            );
        }
    }
}

function shortId(packageName: string): string {
    return packageName.replace(/^@[^/]+\//, '');
}
