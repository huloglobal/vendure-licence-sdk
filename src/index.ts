// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * @huloglobal/vendure-licence-sdk
 *
 * Licence-key validation helpers shared by every commercial HULO
 * Vendure plugin. Each plugin embeds the SDK and calls
 * `verifyLicence(...)` at boot. The SDK:
 *
 *  - Verifies an offline RSA-signed JWT payload (no boot-time network
 *    call required — Vendure stays bootable even when our licence
 *    server is unreachable).
 *  - Optionally polls a revocation list every 7 days so leaked or
 *    refunded keys can be cancelled.
 *  - Exposes a single `LicenceStatus` object plugins can read to
 *    decide whether to enable write paths / paid features.
 *
 * Plugins are expected to fail-soft: if no key is supplied or the key
 * is invalid, the plugin should still register without crashing, log a
 * clear warning, and disable mutation paths or restrict to a free
 * tier. The end-user can always upgrade by supplying a valid key.
 */

export { verifyLicence } from './verify';
export { LicenceStatus, LicencePayload, VerifyLicenceOptions } from './types';
export { RevocationChecker } from './revocation';
export { UpdateChecker, UpdateStatus, UpdateAdvisory } from './update-check';
export {
    hostedBaseUrl, hostedCredentials, hostedRequest, registerLicenceKeyProvider, registerEvalTokenProvider,
    authorizationHeader, sourceInfo, HULO_SUPPORT,
} from './hosted';
export type { HostedCredentials, HostedResult, SourceInfo } from './hosted';
export {
    verifyHmacSha256,
    signValue,
    verifySignedValue,
    RateLimiter,
    RateLimiterOptions,
    applySecurityHeaders,
    isUrlOnAllowlist,
    hashIp,
    randomToken,
} from './security';
export { startRetentionSweeper, RetentionOptions } from './retention';
export {
    PluginPrefs, composeDigest, emailLayout, EmailLayoutInput, formatStat, licenceLifecycleNotice, smtpTransportFromEnv, WeeklyDigest,
    DigestStat, DigestTip, DigestInput, DigestMail, DigestFormat, MailLike, MailTransport,
    WeeklyDigestOptions, WeeklyDigestSettings,
} from './engagement';
export { isLicensed, tierOf, Tier, EffectiveTier, effectiveTierOf, hasPremiumAccess, premiumFeatureError } from './tier-gate';
export { EvaluationClient, EvaluationClientOptions, EvaluationState, EvalStatsProvider, evalInstanceId, verifyEvalToken, HULO_EVAL_PUBLIC_KEY } from './evaluation';
export { LicenceStore, SqlQueryFn } from './licence-store';
export { PurchaseClaimClient, PurchaseClaimOptions, PurchaseClaimStatus, PurchasePlan } from './purchase-claim';
export { describeLicence, LicenceSummary } from './licence-info';
export { performSelfUpdate, selfUpdateEnv, SelfUpdateEnv, SelfUpdateResult } from './self-update';
export { Heartbeat, HeartbeatOptions, fingerprintPublicKey } from './heartbeat';
export {
    classifyEmailEvent,
    EventClassification,
    ClassificationResult,
    ClassifierInput,
} from './email-event-classifier';
export {
    warnIfIncompatibleVendure,
    isVendureVersionCompatible,
} from './vendure-compat';
export { translateSql, createDbAdapter, adapterFor, dialectOf, isMariaDbOnlyDdl, planMysqlDdl } from './sql-dialect';
export type { SqlDialect, DbAdapter, DbFlavour, TranslateOptions, MysqlDdlPlan, MysqlDdlGuard } from './sql-dialect';
export {
    isAdminApiSession,
    vendureSessionsHaveApiType,
    vendureVersionHasSessionApiType,
    setVendureSessionsHaveApiTypeForTests,
} from './admin-session';
