<p align="center"><a href="https://huloglobal.com/vendure-plugins/"><img src="https://huloglobal.com/vendure-plugins/logos/hulo-global.svg?v=2" width="96" height="96" alt="HULO Global logo"></a></p>

# @huloglobal/vendure-licence-sdk

Shared runtime utilities used by every commercial HULO Vendure plugin.

Consumed by plugins, not by Vendure storefronts directly. Install it as a
runtime dependency of your plugin package, embed your `publicKey` constant
in the plugin source, and wire the helpers in your plugin's `init()`.

Maintained by Wayne Garrison.

## Install

```bash
yarn add @huloglobal/vendure-licence-sdk
```

## What's in the box

| Helper | Purpose |
| --- | --- |
| `verifyLicence(opts)` | Offline RSA-SHA256 JWT verification. No boot-time network call required — Vendure stays bootable even when the licence server is unreachable. |
| `RevocationChecker` | Weekly poll of `revoked.json` with soft-fail caching. Each plugin instantiates one at boot. |
| `UpdateChecker` | 24-hour poll of the npm registry for the package's latest version. Surfaced via the plugin's `/status` endpoint so the admin UI can show an "update available" banner. |
| `startRetentionSweeper({...})` | Daily DELETE-by-age sweeper for log tables. Opt-in via the plugin's `options.retention`. |
| `verifyHmacSha256(body, sig, secret)` | Timing-safe HMAC-SHA256 verification for webhooks. Tolerates the GitHub-style `sha256=` prefix. |
| `signValue(value, secret)` / `verifySignedValue(signed, secret)` | HMAC-tag any string. Used to seal cookies, query parameters and webhook payloads. |
| `RateLimiter` | Token-bucket rate limiter with an LRU-capped keyspace so a flood of keys can't grow memory. |
| `applySecurityHeaders(res, {strict})` | Recommended baseline of security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Resource-Policy`). `strict` adds a tight CSP for JSON / API endpoints. |
| `isUrlOnAllowlist(url, allowed)` | Defends click redirectors from being abused as open redirectors. Wildcard suffixes (`*.example.com`) supported. |
| `hashIp(ip, salt)` | SHA-256 IP hashing with a per-install salt. Lets you keep unique-visitor counts without storing raw addresses. |
| `randomToken(bytes)` | URL-safe random tokens for secrets / one-shot nonces. |

## Minimal plugin boot example

```ts
import {
    RevocationChecker,
    UpdateChecker,
    verifyLicence,
} from '@huloglobal/vendure-licence-sdk';
import { VendurePlugin } from '@vendure/core';

const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
... your plugin's embedded RSA public key ...
-----END PUBLIC KEY-----`;

const PKG_NAME = '@youorg/your-plugin';
const PKG_VERSION = require('../package.json').version;

@VendurePlugin({ /* ... */ })
export class YourPlugin {
    private static revocation: RevocationChecker | null = null;
    private static updates: UpdateChecker | null = null;

    static init(opts: { licenceKey?: string; publicBaseUrl: string }) {
        if (!YourPlugin.revocation) {
            YourPlugin.revocation = new RevocationChecker(
                'https://elite.charity/licence/revoked.json',
            );
            YourPlugin.revocation.start();
        }
        if (!YourPlugin.updates) {
            YourPlugin.updates = new UpdateChecker(PKG_NAME, PKG_VERSION);
            YourPlugin.updates.start();
        }

        const host = (opts.publicBaseUrl || '')
            .replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        const status = verifyLicence({
            licenceKey: opts.licenceKey,
            pluginId: 'your-plugin',
            host,
            publicKey: PUBLIC_KEY,
            revokedIds: YourPlugin.revocation.getRevokedIds(),
        });
        if (!status.valid) {
            console.warn(`[${PKG_NAME}] ${status.message} — running unlicensed`);
        }
        return YourPlugin;
    }
}
```

## Adding rate limiting + retention to a plugin

```ts
import {
    applySecurityHeaders,
    RateLimiter,
    startRetentionSweeper,
} from '@huloglobal/vendure-licence-sdk';

const limiter = new RateLimiter({ capacity: 60, windowMs: 60_000 });

@Controller('your-route')
export class YourController implements OnApplicationBootstrap {
    constructor(private connection: TransactionalConnection) {}

    onApplicationBootstrap() {
        startRetentionSweeper({
            getConnection: () => this.connection.rawConnection,
            table: 'your_log',
            options: { days: 180, maxRows: 1_000_000 },
            label: 'your-plugin',
        });
    }

    @Get('public-endpoint')
    handle(@Req() req: Request, @Res() res: Response) {
        applySecurityHeaders(res);
        if (!limiter.allow(`endpoint|${req.ip}`)) {
            return res.status(429).json({ error: 'Too many requests' });
        }
        return res.json({ ok: true });
    }
}
```

## Webhook HMAC verification

```ts
import { verifyHmacSha256 } from '@huloglobal/vendure-licence-sdk';

@Post('webhook')
async webhook(@Req() req: Request, @Res() res: Response) {
    const sig = req.headers['x-signature'] as string;
    const raw = (req as any).rawBody || JSON.stringify((req as any).body);
    if (!verifyHmacSha256(raw, sig, process.env.WEBHOOK_SECRET!)) {
        return res.status(401).json({ error: 'bad signature' });
    }
    // ...your handler...
    return res.json({ received: true });
}
```

## Licence and source code

This package is free software under the
[GNU Affero General Public License version 3](./LICENSE) (`AGPL-3.0-only`).
You may run, copy, study, modify and redistribute it under that licence,
whether you got it from the [public source](https://github.com/huloglobal/vendure-licence-sdk) or from npm.

- **Modified versions used over a network:** if you modify this plugin and
  let other people use it over a network (for example shop staff in the
  admin or shoppers on the storefront), section 13 of the AGPL requires you
  to offer those users the complete source code of your modified version.
- **What HULO sells:** licence keys that switch on the licensed features,
  updates and security notices delivered through HULO's services,
  HULO-hosted services and support. These are sold separately from the code
  and buying them does not change your rights under the AGPL. See the
  [Plugin Terms](https://huloglobal.com/legal/terms/) and
  [Open source and licensing](https://huloglobal.com/legal/open-source/).
- **Update and security notices:** the admin's update banner asks the HULO
  licence server (`POST /licence/updates/check`) once a day, sending the plugin
  name, its version and the licence key or evaluation token, and nothing
  about the shop's customers. Installs without a key or active evaluation see
  no update or security notices and the one-click updater is off; installing
  any version with npm or yarn is unaffected.
- **Names and logos:** the AGPL does not licence the "HULO" and
  "HULO Global" names or logos. Please do not use them for a modified
  version.
- **Source for this version:** https://github.com/huloglobal/vendure-licence-sdk/tree/v0.16.0

## Merchant engagement kit (0.15.0)

Every HULO plugin ships a weekly "what the plugin did for you" report and a
few lifecycle nudges built on these helpers:

```ts
import { PluginPrefs, WeeklyDigest, smtpTransportFromEnv, licenceLifecycleNotice } from '@huloglobal/vendure-licence-sdk';

const prefs = new PluginPrefs(sql, 'vendure-plugin-geo-block');
await prefs.ensureTable();
const digest = new WeeklyDigest({
    pluginId: 'vendure-plugin-geo-block', pluginName: 'Geo Block', prefs,
    collect: async (from, to) => ({ stats: [...], tips: [...], tier, licence, adminUrl }),
    send: (to, mail) => smtpTransportFromEnv()!.sendMail({ to, ...mail }),
    defaultRecipient: () => describeLicence(status)?.customer ?? null,
});
if (processContext.isWorker) digest.start();   // Monday 08:00 local, once per install
```

`digest.settings()` / `updateSettings()` / `sendNow()` back the "Weekly
report" card on the plugin's admin page. `licenceLifecycleNotice()` returns
the sentence the admin banner shows in the last week of a trial or key.
`Heartbeat.setStatsProvider()` keeps the same usage numbers flowing to the
licence server after purchase.

The report (`composeDigest()`) uses the shared HULO plugin e-mail design: a
600px white card on a light grey background, the store's logo (`logoUrl`, https
only) or its name in bold, a 3px accent bar (`accentColor`, hex, default
`#155dfc`), inline styles only, and a plain-text alternative. Money stats take
an optional ISO `currency` (default GBP). `emailLayout()` exposes the same
shell for plugin e-mails.
