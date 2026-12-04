// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { createHash } from 'crypto';
import { Logger } from '@vendure/core';
import { registerLicenceKeyProvider } from './hosted';

const loggerCtx = 'LicenceSdk:Heartbeat';

/**
 * Anti-tamper telemetry.
 *
 * Each plugin starts a `Heartbeat` at boot. Once a day it POSTs:
 *
 *   {
 *     plugin: '@huloglobal/vendure-plugin-geo-block',
 *     version: '0.3.2',
 *     jti: '<licence id, or "unlicensed">',
 *     fingerprint: '<sha256 of public key + verifier source + version>',
 *     uptimeSec: 12345,
 *     ts: 1782120000,
 *   }
 *
 * to `elite.charity/licence/heartbeat`. The server records the
 * fingerprint against the jti. If the fingerprint of a modified
 * install doesn't match a known-good build, we have proof the
 * install has been tampered with — useful for revocation / support
 * triage / spotting bulk piracy.
 *
 * Privacy posture: NO personal data, NO customer data, NO data the
 * plugin sees from the storefront. Just a 96-byte hash + the licence
 * jti the customer already gave us. Disclosed in the Privacy Policy
 * under legitimate interest (anti-piracy).
 *
 * Opt-out: set `HULO_HEARTBEAT_DISABLED=true` in the host env. Useful
 * for genuinely air-gapped deployments. Doing so does NOT disable the
 * licence — it just stops the daily ping. (We don't enforce "must
 * heartbeat" because the privacy promise is "you can run offline".)
 */
export interface HeartbeatOptions {
    /** Full npm package name. */
    packageName: string;
    /** Current version. */
    packageVersion: string;
    /** The licence JWT, if any. The first 32 chars of the jti are
     *  extracted; the rest of the JWT is never sent. */
    licenceKey?: string;
    /** SHA-256 of the embedded public key used by the verifier. */
    publicKeyFingerprint: string;
    /** SHA-256 of the verifier module's source (computed at build
     *  time and embedded in the plugin — used to detect tampering). */
    verifierFingerprint?: string;
    /** Override the endpoint URL. Default `elite.charity/licence/heartbeat`. */
    endpoint?: string;
    /** Override the period. Default 24h. Minimum enforced 1h. */
    intervalMs?: number;
    /** Live source of the current licence key — wins over `licenceKey`
     *  when set, so a key activated from the admin UI (or installed by the
     *  purchase claim) is reported under its real jti from the next ping.
     *  Return null/undefined when unlicensed. */
    licenceKeyProvider?: () => string | null | undefined;
    /** Optional anonymous usage aggregates (numbers only, e.g.
     *  {ordersHeld: 12}) sent with every ping. Licensed installs use this
     *  so the renewal and win-back emails can say what the plugin did;
     *  the evaluation client carries the same numbers before purchase.
     *  Never include personal data. */
    statsProvider?: () => Promise<Record<string, number>> | Record<string, number>;
}

const DEFAULT_ENDPOINT = process.env.HULO_LICENCE_HEARTBEAT_URL
    || 'https://elite.charity/licence/heartbeat';

export class Heartbeat {
    private readonly opts: HeartbeatOptions;
    private readonly started = Date.now();
    private timer: NodeJS.Timeout | null = null;
    private stopped = false;

    constructor(opts: HeartbeatOptions) {
        this.opts = opts;
        // The hosted services (update notices, feeds) use the same live key.
        registerLicenceKeyProvider(opts.packageName, () => (this.opts.licenceKeyProvider ? this.opts.licenceKeyProvider() : undefined) || this.opts.licenceKey);
    }

    start(): void {
        if (this.timer) return;
        if (String(process.env.HULO_HEARTBEAT_DISABLED || '').toLowerCase() === 'true') {
            Logger.info(`Heartbeat disabled for ${this.opts.packageName} via HULO_HEARTBEAT_DISABLED`, loggerCtx);
            return;
        }
        // First send 60s after boot (gives the host time to settle).
        setTimeout(() => this.ping().catch(() => undefined), 60_000);
        const interval = Math.max(60 * 60 * 1000, this.opts.intervalMs ?? 24 * 60 * 60 * 1000);
        this.timer = setInterval(() => this.ping().catch(() => undefined), interval);
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
    }

    /** Install (or replace) the usage-stats provider after boot. */
    setStatsProvider(fn: HeartbeatOptions['statsProvider']): void {
        this.opts.statsProvider = fn;
    }

    /** Point the heartbeat at the key now in force (admin activation,
     *  purchase-claim install, deactivation → null). */
    setLicenceKey(key: string | null | undefined): void {
        this.opts.licenceKey = key || undefined;
    }

    /** The jti the next ping will report. */
    currentJti(): string {
        const live = this.opts.licenceKeyProvider ? this.opts.licenceKeyProvider() : undefined;
        return this.extractJti(live || this.opts.licenceKey) || 'unlicensed';
    }

    /** Exposed for tests; normally driven by the timer. */
    async pingNow(): Promise<void> { return this.ping(); }

    private async ping(): Promise<void> {
        if (this.stopped) return;
        const url = this.opts.endpoint || DEFAULT_ENDPOINT;
        const fingerprint = createHash('sha256')
            .update(this.opts.packageName + '|' + this.opts.packageVersion + '|' + (this.opts.publicKeyFingerprint || '') + '|' + (this.opts.verifierFingerprint || ''))
            .digest('hex');
        const jti = this.currentJti();
        let stats: Record<string, number> | undefined;
        if (this.opts.statsProvider) {
            try {
                const raw = await this.opts.statsProvider();
                stats = {};
                for (const [k, v] of Object.entries(raw || {}).slice(0, 12)) {
                    if (typeof v === 'number' && isFinite(v) && /^[a-zA-Z0-9_]{1,40}$/.test(k)) stats[k] = Math.round(v);
                }
            } catch { stats = undefined; }
        }
        const body = JSON.stringify({
            plugin: this.opts.packageName,
            version: this.opts.packageVersion,
            jti,
            fingerprint,
            uptimeSec: Math.round((Date.now() - this.started) / 1000),
            ts: Math.floor(Date.now() / 1000),
            ...(stats && Object.keys(stats).length ? { stats } : {}),
        });
        try {
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), 8_000);
            await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body,
                signal: controller.signal,
            }).catch(() => undefined);
            clearTimeout(t);
        } catch {
            // Heartbeat MUST NEVER take down the host. Swallow everything.
        }
    }

    /** Read the `jti` claim out of a JWT without verifying — only used
     *  as an identifier for telemetry. */
    private extractJti(jwt: string | undefined): string | null {
        if (!jwt) return null;
        try {
            const middle = jwt.split('.')[1] || '';
            const payload = JSON.parse(Buffer.from(middle.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
            return typeof payload?.jti === 'string' ? payload.jti.slice(0, 32) : null;
        } catch {
            return null;
        }
    }
}

/** Helper for plugins that embed a public key as a string constant.
 *  Returns the hex SHA-256 of that string. Build-time fingerprinting. */
export function fingerprintPublicKey(pem: string): string {
    return createHash('sha256').update(pem).digest('hex');
}
