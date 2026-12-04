// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Logger } from '@vendure/core';
import { hostedCredentials, hostedRequest, HULO_SUPPORT, sourceInfo, SourceInfo } from './hosted';

const loggerCtx = 'LicenceSdk:UpdateCheck';

export interface UpdateAdvisory {
    id: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    fixedIn: string;
    summary: string;
    publishedAt: string;
    url?: string;
}

export interface UpdateStatus {
    packageName: string;
    current: string;
    latest: string | null;
    updateAvailable: boolean;
    /** A "major"-level update is one where the first non-zero version
     *  component changes (semver-friendly for 0.x packages). */
    isMajor: boolean;
    lastCheckedAt: Date | null;
    lastError: string | null;
    /** True when there is no licence key or active evaluation (or the server
     *  refused it): update and security notices are a HULO service that
     *  comes with a licence. The code stays AGPL-3.0 either way. */
    licenceRequired: boolean;
    /** The latest release fixes a security issue that affects this version. */
    security: boolean;
    advisories: UpdateAdvisory[];
    changelogUrl: string | null;
    support: typeof HULO_SUPPORT;
    /** Where to get this version's source (AGPL section 13). */
    source: SourceInfo;
}

/**
 * Update and security notices for the admin's "update available" banner.
 *
 * Since 0.16.0 they come from the HULO licence server
 * (POST /licence/updates/check) and only for installs with a valid licence
 * key or an active evaluation: the key or evaluation token is found through
 * the plugin's Heartbeat / EvaluationClient (see hosted.ts). Without one the
 * status says `licenceRequired` and shows no version or advisory. The
 * packages themselves stay on the public npm registry and their source on
 * GitHub (AGPL-3.0).
 *
 * Failures (network, 5xx, rate limit) keep the last good answer, so an
 * outage never makes the dashboard misreport; a refused key clears it.
 */
export class UpdateChecker {
    private latest: string | null = null;
    private timer: NodeJS.Timeout | null = null;
    private lastCheckedAt: Date | null = null;
    private lastError: string | null = null;
    private licenceRequired = false;
    private advisories: UpdateAdvisory[] = [];
    private changelogUrl: string | null = null;
    private lastAttempt = 0;
    private inFlight: Promise<UpdateStatus> | null = null;

    constructor(
        private readonly packageName: string,
        private readonly currentVersion: string,
        private readonly pollMs: number = 24 * 60 * 60 * 1000, // 24h
        /** @deprecated kept for compatibility; notices come from the HULO licence server. */
        _registryUrl?: string,
    ) {}

    /** Start the background poll. Idempotent. */
    start(): void {
        if (this.timer) return;
        // First check 45 s after boot: after the evaluation client's first answer (15 s).
        const boot = setTimeout(() => this.refresh().catch(() => undefined), 45_000);
        if (typeof boot.unref === 'function') boot.unref();
        this.timer = setInterval(() => this.refresh().catch(() => undefined), Math.max(60 * 60 * 1000, this.pollMs));
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /** Force a fresh check. Returns the new status. */
    async refresh(): Promise<UpdateStatus> {
        if (this.inFlight) return this.inFlight;
        this.inFlight = this.doRefresh().finally(() => { this.inFlight = null; });
        return this.inFlight;
    }

    private async doRefresh(): Promise<UpdateStatus> {
        this.lastAttempt = Date.now();
        const r = await hostedRequest<any>(this.packageName, '/updates/check', {
            json: { version: this.currentVersion },
            timeoutMs: 8_000,
        });
        if (r.state === 'ok' && r.body) {
            const b = r.body;
            this.latest = typeof b.latest === 'string' && /^\d+\.\d+\.\d+/.test(b.latest) ? b.latest : null;
            this.advisories = Array.isArray(b.advisories) ? b.advisories.slice(0, 20).map(cleanAdvisory).filter(Boolean) as UpdateAdvisory[] : [];
            this.changelogUrl = typeof b.changelogUrl === 'string' && /^https:\/\//.test(b.changelogUrl) ? b.changelogUrl : null;
            this.licenceRequired = false;
            this.lastCheckedAt = new Date();
            this.lastError = null;
        } else if (r.state === 'licence-required') {
            this.latest = null;
            this.advisories = [];
            this.licenceRequired = true;
            this.lastCheckedAt = new Date();
            this.lastError = null;
        } else {
            this.lastError = `update check unavailable (${r.reason || r.status})`;
            Logger.verbose(`Update check for ${this.packageName}: ${this.lastError}`, loggerCtx);
        }
        return this.getStatus();
    }

    getStatus(): UpdateStatus {
        // A licence activated (or an evaluation started) since the last
        // check: ask again soon rather than waiting a day.
        if (this.licenceRequired && Date.now() - this.lastAttempt > 60_000 && hostedCredentials(this.packageName)) {
            this.refresh().catch(() => undefined);
        }
        const updateAvailable = !!this.latest && compareVersions(this.latest, this.currentVersion) > 0;
        const isMajor = updateAvailable
            ? isMajorBump(this.currentVersion, this.latest!)
            : false;
        return {
            packageName: this.packageName,
            current: this.currentVersion,
            latest: this.latest,
            updateAvailable,
            isMajor,
            lastCheckedAt: this.lastCheckedAt,
            lastError: this.lastError,
            licenceRequired: this.licenceRequired,
            security: this.advisories.length > 0,
            advisories: this.advisories,
            changelogUrl: this.changelogUrl,
            support: HULO_SUPPORT,
            source: sourceInfo(this.packageName, this.currentVersion),
        };
    }
}

function cleanAdvisory(a: any): UpdateAdvisory | null {
    if (!a || typeof a.id !== 'string' || typeof a.fixedIn !== 'string') return null;
    const sev = ['low', 'medium', 'high', 'critical'].includes(a.severity) ? a.severity : 'medium';
    return {
        id: a.id.slice(0, 64), severity: sev, fixedIn: a.fixedIn.slice(0, 32),
        summary: String(a.summary || '').slice(0, 500), publishedAt: String(a.publishedAt || '').slice(0, 32),
        ...(typeof a.url === 'string' && /^https:\/\//.test(a.url) ? { url: a.url.slice(0, 300) } : {}),
    };
}

/**
 * Tiny semver-ish compare. Treats versions as dot-separated number
 * components; suffix tags (`-rc.1`, `-beta`) sort before the release.
 * Sufficient for our case — both sides come from npm dist-tags.
 */
function compareVersions(a: string, b: string): number {
    const [ah, at] = splitTag(a);
    const [bh, bt] = splitTag(b);
    const ap = ah.split('.').map(n => parseInt(n, 10) || 0);
    const bp = bh.split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(ap.length, bp.length);
    for (let i = 0; i < len; i++) {
        const av = ap[i] || 0;
        const bv = bp[i] || 0;
        if (av !== bv) return av - bv;
    }
    // Pre-release sorts BEFORE release (0.2.0-rc.1 < 0.2.0).
    if (at && !bt) return -1;
    if (!at && bt) return 1;
    if (at && bt) return at.localeCompare(bt);
    return 0;
}

function splitTag(v: string): [string, string] {
    const dash = v.indexOf('-');
    return dash === -1 ? [v, ''] : [v.slice(0, dash), v.slice(dash + 1)];
}

/**
 * "Major bump" for the dashboard banner — uses the first non-zero
 * version component as the major identifier (so 0.2.x → 0.3.x is major
 * for 0.x packages, where the user expects breaking changes in 0.y
 * bumps).
 */
function isMajorBump(current: string, next: string): boolean {
    const cp = current.split('.').map(n => parseInt(n, 10) || 0);
    const np = next.split('.').map(n => parseInt(n, 10) || 0);
    // Find the first non-zero index of current.
    let i = 0;
    while (i < cp.length && cp[i] === 0) i++;
    return (cp[i] || 0) !== (np[i] || 0);
}
