# Changelog

All notable changes to `@huloglobal/vendure-licence-sdk` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and
this project adheres to [semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.16.1] — 2026-12-14

### Fixed
- **MySQL 8.** `adapterFor(…).query()` now tells MySQL from MariaDB (it asks the server's `VERSION()` once per connection) and, on MySQL only, rewrites the MariaDB-only DDL the plugins run at start-up: `ADD [COLUMN] IF NOT EXISTS`, `ADD [UNIQUE] INDEX|KEY IF NOT EXISTS`, `DROP … IF EXISTS`, `MODIFY|CHANGE [COLUMN] IF EXISTS` (several clauses in one `ALTER TABLE` included) and `CREATE [UNIQUE] INDEX IF NOT EXISTS`. Each `IF [NOT] EXISTS` becomes an `information_schema` check followed by the plain statement for whatever is still needed. MySQL 8 rejects those forms with a syntax error, so plugins could not add their columns and indexes there. When another server adds the same column or index at the same moment, the check is repeated and the statement retried once. MariaDB and PostgreSQL get exactly the SQL they got before (MariaDB, plus that one `SELECT VERSION()`, asked the first time such a statement runs).
- **PostgreSQL ids.** An `id` read from a plugin table (a `BIGSERIAL`, which the `pg` driver returns as a string) and the `insertId` of `{ needInsertId: true }` come back as numbers when they fit in one, as they do on MySQL and MariaDB.

### Added
- `isMariaDbOnlyDdl(sql)` and `planMysqlDdl(sql)`, with the types `DbFlavour`, `MysqlDdlPlan` and `MysqlDdlGuard`.

## [0.16.0] — 2026-12-04

### Added
- `hostedRequest`, `hostedCredentials`, `registerLicenceKeyProvider`, `registerEvalTokenProvider`: authenticated calls to the HULO licence server's hosted services with the install's licence key (from its `Heartbeat`) or its current signed evaluation token (from its `EvaluationClient`); short timeouts, never throws, and callers keep their last good data on any failure. No extra wiring in the plugins.
- `sourceInfo(packageName, version)`: the GitHub source of the exact version (AGPL section 13), and `HULO_SUPPORT`.
- `EvaluationClient.getToken()`.

### Changed
- `UpdateChecker` asks `POST /licence/updates/check` instead of the npm registry. Without a licence key or active evaluation (or when the server refuses it) the status has `licenceRequired: true` and no version; otherwise it carries `latest`, `security` and `advisories`, `changelogUrl`, `support` and `source`. Network failures keep the last good answer.
- `performSelfUpdate` (the admin's one-click updater) needs a licence key or an active evaluation and otherwise names the npm command.
- Licence notices: `LICENSE` preamble rewritten (the AGPL-3.0 applies to the npm build too; no separate commercial licence), SPDX and copyright headers, README "Licence and source code" section.

## [0.15.8] — 2026-12-02

### Changed
- **One evaluation per site — trials can no longer be reset.** `EvaluationClient` now reports the
  shop host it serves (`site` option, defaulting to the host the plugin verified its licence for via
  `verifyLicence`), and the licence server anchors the evaluation on that site — or, for localhost,
  private, IP-literal and tunnel hosts, on the install's public address network. A new container
  hostname, a new database or a reinstall joins the ORIGINAL evaluation; expired stays expired.
- **Signed evaluation state.** Premium is granted only from a `hulo-eval.v1` token signed with the
  HULO licence key and bound to a fresh per-request nonce. Unsigned answers (for example from a fake
  `HULO_LICENCE_EVAL_URL`) and replayed old answers are ignored. A token can never pass as a licence.
- **Server time, monotonic clock.** Days left are counted from the server's issue time on a monotonic
  clock, so changing the system clock changes nothing. During a licence-server outage the last
  verified state is kept and still runs out at its end (before, an `eval` answer stayed active in
  memory for as long as the process ran). Still fail-closed: no premium before the first verified
  answer.

### Added
- `EvaluationClientOptions.site` and `.publicKey`; `EvaluationState.reason` / `.message` (e.g.
  `site-limit` when an address has started too many evaluations); `EvaluationClient.getSite()`;
  `verifyEvalToken()` and `HULO_EVAL_PUBLIC_KEY` exports.

## [0.15.7] — 2026-11-16

### Changed
- **Weekly report restyled** to the shared HULO plugin e-mail design (matching the storefront order
  e-mails): a 600px white card with a 1px border and 10px radius on `#f3f4f6`, the store name (or an
  optional `logoUrl`) above a 3px accent bar, 22px heading, info and warning boxes, primary and outline
  buttons, a "Kind regards" sign-off and an 11px footer strip. Arial, table layout, inline styles only;
  every value is escaped. The plain-text alternative is unchanged apart from the sign-off.
- The free-tier call to action now reads "Get a licence" (it said "Start the 14-day free trial";
  the evaluation needs no card and is not a purchase).

### Added
- `DigestInput.logoUrl` (https only) and `DigestInput.accentColor` (hex; anything else falls back to
  `#155dfc`), both optional.
- `DigestStat.currency` (ISO 4217) for `format: 'pence'` stats; money was always shown in pounds.
  Defaults to GBP, so existing reports are unchanged.
- `emailLayout()`: the same e-mail shell for plugin e-mails.

### Dependencies
- Dev: `@nestjs/common` ^12.5.0, `typescript` ^5.9.3, `vitest` ^2.1.9 (held on 2.x: the monorepo
  harness pins Vitest 2.1.9 for every package).

## [0.15.6] — 2026-11-13

### Added
- `isAdminApiSession(ctx)`: for plugin REST routes gated by an admin permission. Vendure 3.8 records the API
  each session was created on (`session.apiType`) and refuses Shop-API sessions on the Admin API
  (GHSA-5fpx-9m35-w745), but leaves plugin REST routes to the plugin. The helper applies core's rule: on
  3.8+ only `apiType === 'admin'` passes (pre-3.8 API-key sessions too, as in core); anonymous or missing
  sessions are left to the permission check; on Vendure 3.5 to 3.7 it always returns `true`. Also exported:
  `vendureSessionsHaveApiType()`, `vendureVersionHasSessionApiType(version)` and a test hook.

### Compatibility
- **Tested with Vendure 3.8.2** (NestJS 12, `@nestjs/graphql` 14, Apollo Server 5).

## [0.15.5] — 2026-11-05

### Package metadata
- The `license` field is now `AGPL-3.0-only`, matching `LICENSE`, which grants the GNU Affero
  General Public License version 3 (it said `AGPL-3.0-or-later`). Published npm builds remain under the
  separate commercial licence described in `LICENSE`. No code changes.

## [0.15.4] — 2026-11-04

### Fixed
- **Postgres: affected-row counts.** `adapterFor(...).query(sql, params, { needAffected: true })`
  returned `affectedRows: 2` for every `UPDATE` and `DELETE`, because TypeORM's Postgres driver
  answers those with `[rows, rowCount]` and the adapter counted the pair. It now reads `rowCount`,
  so callers that test "did this update hit a row" or loop "until fewer than a batch were deleted"
  behave the same on Postgres as on MySQL/MariaDB. Until now, on Postgres, a check for "exactly one
  row" always failed and a check for "any row" always passed. For example, Quotations could not
  allocate a quote number, and two Business Credit redemptions at the same moment could spend the
  same loyalty points.
- **Postgres: the first weekly report.** `PluginPrefs.cas(key, null, value)` (the first write of a
  value) returned `false` on Postgres even when it had written the row, because an `INSERT` without
  `RETURNING` comes back as an empty row list. The weekly report's first send was therefore skipped
  and the report started a week late. The insert now asks the adapter for its row count.
  `SqlQueryFn`'s options gain the optional `needAffected`.
- MySQL and MariaDB behave exactly as before. The 2026-11-04 releases of Business Credit, Checkout
  Guard, Fraud Prevention, Geo Block, Payments, Quotations, Review Requests and Visitor Analytics
  depend on `^0.15.4`.

### Package metadata
- `homepage` is now https://huloglobal.com/vendure-plugins/ instead of the GitHub repository.
- The `description` lists what the SDK provides, and keywords add `licensing` and `jwt`.
- The README's Licence section said MIT; it now says AGPL-3.0, as `LICENSE` does, with a separate commercial licence for the npm builds.

## [0.15.3] — 2026-11-04

### Documentation
- The README now shows the HULO Global logo, hosted on huloglobal.com so it displays on npm and GitHub alike, linking to the product page. No code changes.

## [0.15.2] — 2026-11-03

### Fixed
- `WeeklyDigest`: when the very first weekly send failed, the clock was
  "given back" as an empty `digest.lastSentAt`, which never matched the
  `null` the next tick compared against, so the report was never sent again.
  The row is now removed instead (new `PluginPrefs.casDelete`) and the next
  tick retries.

## [0.15.1] — 2026-10-11

### Fixed
- `Heartbeat` reported `jti: "unlicensed"` forever when the key was activated
  from the admin UI or installed by the purchase claim after boot. New
  `setLicenceKey(key)` and the `licenceKeyProvider` option make it report the
  key now in force (`currentJti()` exposes it), so the licence server keeps
  the usage stats on the right record.

## [0.15.0] — 2026-10-11

### Added
- Merchant engagement kit (`src/engagement.ts`): `PluginPrefs` (one shared
  `hulo_plugin_prefs` table for small per-plugin settings, with an atomic
  compare-and-set), `composeDigest()` (the weekly "what the plugin did for
  you" report, text + HTML, with week-over-week deltas, next-step tips and
  the trial/free upsell block), `WeeklyDigest` (once-a-week scheduler that
  is safe across worker replicas, `sendNow()` preview, settings API),
  `smtpTransportFromEnv()` (pooled nodemailer transport from `SMTP_*`,
  optional peer dependency) and `licenceLifecycleNotice()` (the one line to
  show when a trial, evaluation or key is about to end).
- `Heartbeat` accepts a `statsProvider` / `setStatsProvider()` so licensed
  installs keep reporting anonymous usage aggregates after purchase — the
  licence server uses them in renewal and win-back emails.

## [0.14.1] — 2026-09-02

### Changed
- **Branding.** The bundled `hulo-global-logo.svg` is now the HG wordmark on the HULO black rounded square (the same mark as the huloglobal.com header), with explicit `-light` and `-dark` variants alongside the auto-switching default.

## [0.14.0] — 2026-09-02

### Added
- **`PurchaseClaimClient.billingPortalUrl()`** — Stripe billing-portal link for the subscription behind an install's licence (ownership proven by the buy-from-admin claim or the signed key).
- **`describeLicence()`** — admin-facing summary of a verified licence (plan, customer, expiry, trial end, master flag) for the "Licence & billing" card.

## [0.13.0] — 2026-09-02

### Changed
- **`EvaluationClient` is now fail-closed.** It starts inactive and only grants premium access on an explicit `eval` answer from the licence server. The 14-day trial is now a card-backed Stripe trial started from the plugin's admin page (which mints a real licence), so registration alone never unlocks premium features — including when the licence server is unreachable.

## [0.12.0] — 2026-09-02

### Added
- **`PurchaseClaimClient`** — buy-from-admin with automatic licence installation. Creates a claim-tagged buy-page link (`instance` + `claim`), persists it in the shared `hulo_licence_claim` table, polls `POST /licence/claim` until the purchase completes, verifies and installs the key through the plugin's own `onLicence` hook, and re-checks daily so renewed subscription keys land automatically. Fail-soft throughout.

## [0.11.1] — 2026-09-02

### Changed
- **Branding.** The bundled `hulo-global-logo.svg` now uses the inline HG monogram (H and G share cap height and baseline).

## [0.11.0] — 2026-09-01

### Added
- **Master licences + hardware binding.** `verifyLicence` now accepts a
  `pluginId: '*'` master licence that activates every HULO plugin, and an
  optional `instanceId` claim that binds any licence to one machine's
  stable fingerprint (the evaluation client's hostname|platform hash).
  Master licences are only ever accepted with a hardware binding; a bound
  key is inert on any other machine. Ordinary per-plugin keys are
  unchanged.

## [0.10.0] — 2026-08-25

### Added
- **PostgreSQL support.** New `sql-dialect` module: `createDbAdapter()` /
  `adapterFor()` wrap a TypeORM connection and transparently translate the
  plugins' MySQL-flavoured SQL for Postgres — placeholders (`?` → `$n`),
  identifier quoting, upserts (`ON DUPLICATE KEY UPDATE` → `ON CONFLICT`),
  `INSERT IGNORE`, `DATE_SUB`/`DATE_ADD`, `GROUP_CONCAT`, `SUBSTRING_INDEX`,
  `IF()`, `TIMESTAMPDIFF`, DDL type mapping with inline-index extraction,
  aggregate casts, `DELETE … ORDER BY … LIMIT` emulation, and camelCase
  result-key restoration. MySQL/MariaDB installs are byte-identical
  passthrough. Verified against PostgreSQL 17 with the full query corpus of
  all five plugins.

## [0.6.0] — 2026-07-04

### Added
- `warnIfIncompatibleVendure()` — helper each HULO plugin can call in its
  `init()` to log a non-fatal warning when `@vendure/core` at runtime is
  outside the range the plugin was tested against. Fail-open on unparseable
  versions so we never spam production logs.
- `isVendureVersionCompatible()` — the underlying semver-lite comparison used
  by the helper, exposed separately so callers can gate features on the
  detected version. Handles pre-release suffixes.
- Unit test suite for the classifier and the new compat helper. Runs on push
  and PR via GitHub Actions. 31 tests, no snapshots.

### Changed
- Bumped internally to signal the new public API. No breaking changes; the
  0.5.x classifier surface is unchanged.

## [0.5.0] — 2026-06-30

### Added
- `classifyEmailEvent()` — moved out of the ELITE backend into the SDK so any
  HULO plugin (or third-party Vendure plugin) can classify email events
  consistently. Returns `human_likely` / `machine_likely` / `unknown` plus a
  list of short reason codes: `gmail-proxy`, `ampp` (Apple Mail Privacy
  Protection), `safelinks`, `outlook-proxy`, `proofpoint`, `mimecast`,
  `barracuda`, `symantec`, `forcepoint`, `datacentre`, `vpn`, `tor`,
  `bot-ua`, `headless`, `cli-ua`, `prefetch`, `scanner-ua`, and more.
- Advisory-not-decisive by design — reason codes surface *why* an event was
  scored machine-likely, but the classifier is documented as never being the
  sole basis for any operational decision.

## [0.4.0] — 2026-06-23

### Added
- `Heartbeat` class — plugins send one anonymous fingerprint per day to the
  licence server. Contains a SHA-256 of the embedded public key + verifier
  source; no personal data, no customer data. Lets us detect tampered
  installs running modified builds. Opt-out via
  `HULO_HEARTBEAT_DISABLED=true`.
- `fingerprintPublicKey()` — helper for computing the fingerprint the
  heartbeat needs, so plugins can pass it in at boot.
- Tier-gating helpers: `isLicensed()`, `tierOf()`, `premiumFeatureError()`.
  A single import so paid features can be gated at each call site with one
  line of code — commenting out a boot check is no longer enough to unlock
  the plugin.

### Changed
- Relicensed the GitHub source to AGPL-3.0. Published npm builds remain
  under the commercial licence documented at
  <https://huloglobal.com/legal/terms/>.

## [0.3.1] — 2026-06-21

### Changed
- README refresh — documents every shipped helper with copy-paste examples.

## [0.3.0] — 2026-06-20

### Added
- Shared security primitives: `verifyHmacSha256`, `signValue` /
  `verifySignedValue`, `RateLimiter` with LRU keyspace cap,
  `applySecurityHeaders`, `isUrlOnAllowlist`, `hashIp`, `randomToken`. Every
  plugin uses these instead of hand-rolling crypto — one audit surface, one
  place to patch.
- Opt-in retention sweeper: `startRetentionSweeper()` schedules a rolling
  DELETE-by-age job for any entity table, wired via plugin options.

## [0.2.0] — 2026-06-20

### Added
- `UpdateChecker` — plugins poll the npm registry every 24h and surface
  "update available" in the admin UI. Zero-op in dev.

## [0.1.0] — 2026-06-19

### Added
- Initial release. RS256 licence-key verification (offline JWT plus periodic
  revocation polling), `LicenceStatus` object, `RevocationChecker`, plugin
  `init()` scaffolding.

[0.15.1]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.15.1
[0.15.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.15.0
[0.6.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.6.0
[0.5.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.5.0
[0.4.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.4.0
[0.3.1]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.3.1
[0.3.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.3.0
[0.2.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.2.0
[0.1.0]: https://github.com/exceeded/vendure-licence-sdk/releases/tag/v0.1.0
