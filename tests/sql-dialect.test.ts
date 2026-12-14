// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { translateSql, dialectOf, createDbAdapter } from '../src/sql-dialect';

const pg = (sql: string, opts?: any) => translateSql(sql, 'postgres', opts);

describe('dialectOf', () => {
    it('maps types', () => {
        expect(dialectOf({ options: { type: 'postgres' } })).toBe('postgres');
        expect(dialectOf({ options: { type: 'mariadb' } })).toBe('mysql');
        expect(dialectOf({ options: { type: 'mysql' } })).toBe('mysql');
        expect(dialectOf({} as any)).toBe('mysql');
    });
});

describe('mysql passthrough', () => {
    it('returns sql byte-identical on mysql', () => {
        const sql = "SELECT `a` FROM `order` WHERE x = ? AND createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)";
        expect(translateSql(sql, 'mysql')).toBe(sql);
    });
});

describe('postgres translation', () => {
    it('backticks → double quotes', () => {
        expect(pg('SELECT `a` FROM `order`')).toBe('SELECT "a" FROM "order"');
    });

    it('? → $n, skipping string literals', () => {
        expect(pg("SELECT * FROM t WHERE a = ? AND b = 'x?y' AND c = ?"))
            .toBe("SELECT * FROM t WHERE a = $1 AND b = 'x?y' AND c = $2");
    });

    it('DATE_SUB with placeholder', () => {
        expect(pg('WHERE createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)'))
            .toBe('WHERE createdAt > (NOW() - make_interval(days => $1))');
    });

    it('DATE_SUB with literal + hours', () => {
        expect(pg('WHERE t > DATE_SUB(NOW(), INTERVAL 24 HOUR)'))
            .toBe('WHERE t > (NOW() - make_interval(hours => 24))');
    });

    it('DATE_ADD', () => {
        expect(pg('SELECT DATE_ADD(NOW(), INTERVAL 7 DAY)'))
            .toBe('SELECT (NOW() + make_interval(days => 7))');
    });

    it('INSERT IGNORE → ON CONFLICT DO NOTHING', () => {
        expect(pg('INSERT IGNORE INTO t (a) VALUES (?)'))
            .toBe('INSERT INTO t (a) VALUES ($1) ON CONFLICT DO NOTHING');
    });

    it('ON DUPLICATE KEY UPDATE → ON CONFLICT DO UPDATE', () => {
        const sql = 'INSERT INTO cfg (channelId, a, b) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE a=VALUES(a), b=VALUES(b)';
        expect(pg(sql, { conflictColumns: ['channelId'] }))
            .toBe('INSERT INTO cfg (channelId, a, b) VALUES ($1, $2, $3) ON CONFLICT (channelId) DO UPDATE SET a=EXCLUDED.a, b=EXCLUDED.b');
    });

    it('ON DUPLICATE without conflictColumns throws', () => {
        expect(() => pg('INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a=VALUES(a)')).toThrow(/conflictColumns/);
    });

    it('COUNT/SUM casts', () => {
        expect(pg('SELECT COUNT(*) AS n, SUM(total) AS s FROM t'))
            .toBe('SELECT COUNT(*)::int AS n, SUM(total)::float8 AS s FROM t');
    });

    it('GROUP_CONCAT plain and with ORDER BY/SEPARATOR', () => {
        expect(pg('SELECT GROUP_CONCAT(name) FROM t'))
            .toBe("SELECT STRING_AGG((name)::text, ',') FROM t");
        expect(pg("SELECT GROUP_CONCAT(ve.url ORDER BY ve.createdAt ASC SEPARATOR '|') FROM t"))
            .toBe("SELECT STRING_AGG((ve.url)::text, '|' ORDER BY ve.createdAt ASC) FROM t");
    });

    it('SUBSTRING_INDEX nested → split_part', () => {
        expect(pg("SELECT SUBSTRING_INDEX(SUBSTRING_INDEX(meta, ':', -1), ',', 1) FROM t"))
            .toBe("SELECT split_part(split_part(meta, ':', -1), ',', 1) FROM t");
    });

    it('IF → CASE WHEN', () => {
        expect(pg("SELECT IF(referrerDomain IS NOT NULL, 'referral', 'none') FROM t"))
            .toBe("SELECT CASE WHEN referrerDomain IS NOT NULL THEN 'referral' ELSE 'none' END FROM t");
    });

    it('AS UNSIGNED → AS BIGINT', () => {
        expect(pg('SELECT CAST(x AS UNSIGNED) FROM t')).toBe('SELECT CAST(x AS BIGINT) FROM t');
    });

    it('TIMESTAMPDIFF SECOND', () => {
        expect(pg('SELECT TIMESTAMPDIFF(SECOND, MIN(createdAt), MAX(createdAt)) FROM t'))
            .toBe('SELECT (EXTRACT(EPOCH FROM (MAX(createdAt) - MIN(createdAt))))::int FROM t');
    });

    it('DDL: AUTO_INCREMENT, TINYINT, DATETIME, inline INDEX extraction', () => {
        const ddl = `CREATE TABLE IF NOT EXISTS review_log (
                id INT AUTO_INCREMENT PRIMARY KEY,
                enabled TINYINT NOT NULL DEFAULT 0,
                createdAt DATETIME NOT NULL,
                INDEX idx_rl_order (orderId),
                INDEX idx_rl_email (email, createdAt)
            )`;
        const out = pg(ddl);
        expect(out).toContain('BIGSERIAL PRIMARY KEY');
        expect(out).toContain('SMALLINT NOT NULL DEFAULT 0');
        expect(out).toContain('TIMESTAMP NOT NULL');
        expect(out).not.toMatch(/INDEX idx_rl_order \(orderId\),/);
        expect(out).toContain('CREATE INDEX IF NOT EXISTS idx_rl_order ON review_log (orderId)');
        expect(out).toContain('CREATE INDEX IF NOT EXISTS idx_rl_email ON review_log (email, createdAt)');
    });
});

describe('postgres translation — round 2', () => {
    it('UPDATE alias SET alias.col strips alias in SET only', () => {
        const sql = "UPDATE abandoned_cart ac SET ac.status = 'converted', ac.recoveredAt = NOW() WHERE ac.status = 'abandoned' AND EXISTS (SELECT 1 FROM visitor_event ve WHERE ve.sessionId = ac.sessionId)";
        const out = translateSql(sql, 'postgres');
        expect(out).toContain("SET status = 'converted', recoveredAt = NOW()");
        expect(out).toContain("WHERE ac.status = 'abandoned'");
        expect(out).toContain('ve.sessionId = ac.sessionId');
    });

    it('DELETE ORDER BY LIMIT → ctid subselect', () => {
        expect(translateSql('DELETE FROM `visitor_event` ORDER BY `createdAt` ASC LIMIT ?', 'postgres'))
            .toBe('DELETE FROM "visitor_event" WHERE ctid IN (SELECT ctid FROM "visitor_event" ORDER BY "createdAt" ASC LIMIT $1)');
    });

    it('NOW(3) → NOW()', () => {
        expect(translateSql('UPDATE t SET lastUpdated = NOW(3) WHERE id = ?', 'postgres'))
            .toBe('UPDATE t SET lastUpdated = NOW() WHERE id = $1');
    });

    it('ON UPDATE CURRENT_TIMESTAMP stripped from DDL', () => {
        const out = translateSql('CREATE TABLE IF NOT EXISTS s (updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)', 'postgres');
        expect(out).toBe('CREATE TABLE IF NOT EXISTS s (updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)');
    });

    it('upsert with non-VALUES assignment (increment)', () => {
        const out = translateSql(
            'INSERT INTO product_co_view (a, b, viewsTogether) VALUES (?, ?, 1) ON DUPLICATE KEY UPDATE viewsTogether = viewsTogether + 1, lastUpdated = NOW(3)',
            'postgres', { conflictColumns: ['a', 'b'] });
        expect(out).toBe('INSERT INTO product_co_view (a, b, viewsTogether) VALUES ($1, $2, 1) ON CONFLICT (a, b) DO UPDATE SET viewsTogether = viewsTogether + 1, lastUpdated = NOW()');
    });
});

describe('adapter row-key restoration (postgres)', () => {
    it('renames lowercase pg keys back to the camelCase used in the query', async () => {
        const { createDbAdapter } = await import('../src/sql-dialect');
        const fake = {
            options: { type: 'postgres' },
            query: async () => [{ sessionid: 's1', firsturl: '/a', plainlower: 1 }],
        };
        const db = createDbAdapter(fake as any);
        const rows = await db.query('SELECT sessionId, x AS firstUrl, plainlower FROM visitor_event');
        expect(rows[0].sessionId).toBe('s1');
        expect(rows[0].firstUrl).toBe('/a');
        expect(rows[0].plainlower).toBe(1);
        expect(rows[0]).not.toHaveProperty('sessionid');
    });

    it('mysql path is a pure passthrough', async () => {
        const { createDbAdapter } = await import('../src/sql-dialect');
        let seen = '';
        const fake = { options: { type: 'mariadb' }, query: async (s: string) => { seen = s; return [{ a: 1 }]; } };
        const db = createDbAdapter(fake as any);
        await db.query('SELECT `a` FROM t WHERE x = ?', [1]);
        expect(seen).toBe('SELECT `a` FROM t WHERE x = ?');
    });
});


describe('affected rows through TypeORM (postgres)', () => {
    const pg = (answer: any) => createDbAdapter({ options: { type: 'postgres' }, query: async () => answer });
    it('reads rowCount from the [rows, rowCount] pair TypeORM returns for UPDATE and DELETE', async () => {
        expect((await pg([[{ '?column?': 1 }, { '?column?': 1 }, { '?column?': 1 }], 3]).query('UPDATE t SET a = 1', [], { needAffected: true })).affectedRows).toBe(3);
        expect((await pg([[], 0]).query('DELETE FROM t WHERE id = ?', [1], { needAffected: true })).affectedRows).toBe(0);
        expect((await pg([[{ '?column?': 1 }], 1]).query('DELETE FROM t WHERE id = ?', [1], { needAffected: true })).affectedRows).toBe(1);
    });
    it('still counts the rows of INSERT … RETURNING and keeps the insert id', async () => {
        const one = await pg([{ id: 7 }]).query('INSERT INTO t (a) VALUES (?)', [1], { needInsertId: true });
        expect(one).toEqual({ insertId: 7, affectedRows: 1 });
        const two = await pg([{ id: 8 }, { id: 9 }]).query('INSERT INTO t (a) VALUES (?), (?)', [1, 2], { needAffected: true });
        expect(two.affectedRows).toBe(2);
    });
});

/**
 * A MySQL-protocol server stand-in: answers SELECT VERSION() and the
 * information_schema existence checks from an in-memory schema, and applies
 * the plain ALTER / CREATE INDEX / DROP INDEX statements the adapter sends.
 */
function fakeServer(version: string, type = 'mysql') {
    const columns = new Map<string, Set<string>>([['quotation', new Set(['id', 'status'])], ['payment', new Set(['id', 'transactionId'])]]);
    const indexes = new Map<string, Set<string>>([['quotation', new Set(['PRIMARY'])], ['payment', new Set(['PRIMARY'])]]);
    const fks = new Map<string, Set<string>>([['quotation', new Set()]]);
    const sent: Array<{ sql: string; params?: any[] }> = [];
    let failNextWith: number | null = null;
    const raw = {
        options: { type },
        async query(sql: string, params?: any[]) {
            sent.push({ sql, params });
            if (/^SELECT VERSION\(\)/i.test(sql)) return [{ v: version }];
            const m = sql.match(/FROM information_schema\.(COLUMNS|STATISTICS|TABLE_CONSTRAINTS)/i);
            if (m) {
                const [table, name] = (params || []).slice(-2).map((p: string) => String(p).toLowerCase());
                const pool = m[1].toUpperCase() === 'COLUMNS' ? columns : m[1].toUpperCase() === 'STATISTICS' ? indexes : fks;
                const has = [...(pool.get(table) || [])].some(n => n.toLowerCase() === name);
                return [{ n: has ? '1' : '0' }]; // TypeORM's mysql driver returns COUNT(*) as a string
            }
            if (failNextWith) { const errno = failNextWith; failNextWith = null; throw Object.assign(new Error(`errno ${errno}`), { errno }); }
            const isMysql = !/mariadb/i.test(version) && type !== 'sqljs';
            if (isMysql && /IF\s+(NOT\s+)?EXISTS/i.test(sql) && /^(ALTER|CREATE\s+(UNIQUE\s+)?INDEX|DROP\s+INDEX)/i.test(sql)) {
                throw Object.assign(new Error("You have an error in your SQL syntax near 'IF NOT EXISTS'"), { errno: 1064 });
            }
            let a: RegExpMatchArray | null;
            if ((a = sql.match(/^ALTER TABLE `?(\w+)`? ([\s\S]+)$/))) {
                for (const clause of a[2].split(/,\s*(?=ADD|DROP|MODIFY|CHANGE)/)) {
                    let c: RegExpMatchArray | null;
                    if ((c = clause.match(/^ADD COLUMN `?(\w+)`?/))) columns.get(a[1])?.add(c[1]);
                    else if ((c = clause.match(/^ADD (?:UNIQUE )?(?:INDEX|KEY) `?(\w+)`?/))) indexes.get(a[1])?.add(c[1]);
                    else if ((c = clause.match(/^DROP COLUMN `?(\w+)`?/))) columns.get(a[1])?.delete(c[1]);
                    else if ((c = clause.match(/^DROP INDEX `?(\w+)`?/))) indexes.get(a[1])?.delete(c[1]);
                }
            } else if ((a = sql.match(/^CREATE (?:UNIQUE )?INDEX `?(\w+)`? ON `?(\w+)`?/))) indexes.get(a[2])?.add(a[1]);
            else if ((a = sql.match(/^DROP INDEX `?(\w+)`? ON `?(\w+)`?/))) indexes.get(a[2])?.delete(a[1]);
            return { affectedRows: 0, insertId: 0, warningStatus: 0 };
        },
    };
    return { raw, sent, columns, indexes, failNext: (errno: number) => { failNextWith = errno; } };
}
const ddlSent = (sent: Array<{ sql: string }>) => sent.filter(s => !/^SELECT /i.test(s.sql)).map(s => s.sql);

describe('isMariaDbOnlyDdl / planMysqlDdl', () => {
    it('recognises every MariaDB-only DDL form and nothing else', async () => {
        const { isMariaDbOnlyDdl } = await import('../src/sql-dialect');
        for (const sql of [
            'ALTER TABLE quotation ADD COLUMN IF NOT EXISTS paidAt DATETIME NULL',
            'ALTER TABLE quotation ADD IF NOT EXISTS paidAt DATETIME NULL',
            'ALTER TABLE quotation ADD INDEX IF NOT EXISTS idx_q (status)',
            'ALTER TABLE quotation ADD UNIQUE INDEX IF NOT EXISTS uq_q (channelId, reference)',
            'ALTER TABLE quotation ADD UNIQUE KEY IF NOT EXISTS uq_q (reference)',
            'CREATE INDEX IF NOT EXISTS idx_p ON payment (`transactionId`)',
            'CREATE UNIQUE INDEX IF NOT EXISTS uq ON hulo_subscription (orderCode, variantId)',
            'ALTER TABLE quotation DROP COLUMN IF EXISTS legacy',
            'ALTER TABLE quotation DROP INDEX IF EXISTS idx_old',
            'DROP INDEX IF EXISTS idx_old ON quotation',
            'ALTER TABLE quotation MODIFY COLUMN IF EXISTS status VARCHAR(32) NOT NULL',
            'ALTER TABLE quotation CHANGE COLUMN IF EXISTS old_name newName INT NULL',
        ]) expect(isMariaDbOnlyDdl(sql), sql).toBe(true);
        for (const sql of [
            'CREATE TABLE IF NOT EXISTS quotation (id INT AUTO_INCREMENT PRIMARY KEY)',
            'DROP TABLE IF EXISTS quotation',
            'SELECT * FROM t WHERE NOT EXISTS (SELECT 1 FROM u)',
            'ALTER TABLE quotation ADD COLUMN paidAt DATETIME NULL',
            "INSERT INTO log (msg) VALUES ('ALTER TABLE x ADD COLUMN IF NOT EXISTS y INT')",
        ]) expect(isMariaDbOnlyDdl(sql), sql).toBe(false);
    });

    it('plans several clauses in one ALTER, keeping commas inside types, defaults and index columns', async () => {
        const { planMysqlDdl } = await import('../src/sql-dialect');
        const plan = planMysqlDdl("ALTER TABLE `quotation` ADD COLUMN IF NOT EXISTS amount DECIMAL(10,2) NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS note VARCHAR(20) NOT NULL DEFAULT 'a, b', ADD INDEX IF NOT EXISTS idx_q (channelId, reference), ALGORITHM=INPLACE")!;
        expect(plan.table).toEqual({ name: 'quotation' });
        expect(plan.clauses.map(c => c.text)).toEqual([
            'ADD COLUMN amount DECIMAL(10,2) NOT NULL DEFAULT 0',
            "ADD COLUMN note VARCHAR(20) NOT NULL DEFAULT 'a, b'",
            'ADD INDEX idx_q (channelId, reference)',
            'ALGORITHM=INPLACE',
        ]);
        expect(plan.clauses.map(c => c.guard?.name)).toEqual(['amount', 'note', 'idx_q', undefined]);
        expect(plan.build(['ADD COLUMN x INT'])).toBe('ALTER TABLE `quotation` ADD COLUMN x INT');
    });

    it('plans CREATE INDEX and DROP INDEX … ON with a schema-qualified table', async () => {
        const { planMysqlDdl } = await import('../src/sql-dialect');
        const create = planMysqlDdl('CREATE UNIQUE INDEX IF NOT EXISTS uq_hs ON shop.hulo_subscription (orderCode, variantId)')!;
        expect(create.table).toEqual({ schema: 'shop', name: 'hulo_subscription' });
        expect(create.clauses[0]).toEqual({ text: 'CREATE UNIQUE INDEX uq_hs ON shop.hulo_subscription (orderCode, variantId)', guard: { object: 'index', name: 'uq_hs', runWhen: 'absent' } });
        const drop = planMysqlDdl('DROP INDEX IF EXISTS `idx_old` ON `quotation`')!;
        expect(drop.clauses[0]).toEqual({ text: 'DROP INDEX `idx_old` ON `quotation`', guard: { object: 'index', name: 'idx_old', runWhen: 'present' } });
    });

    it('returns null for portable statements and throws for MariaDB-only forms it does not know', async () => {
        const { planMysqlDdl } = await import('../src/sql-dialect');
        expect(planMysqlDdl('ALTER TABLE quotation ADD COLUMN paidAt DATETIME NULL')).toBeNull();
        expect(() => planMysqlDdl('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS (a INT, b INT)')).toThrow(/unsupported/);
    });
});

describe('MySQL 8: MariaDB-only DDL becomes information_schema checks + plain statements', () => {
    it('adds only the missing columns and indexes, in one ALTER', async () => {
        const srv = fakeServer('8.4.13');
        const db = createDbAdapter(srv.raw);
        await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS status VARCHAR(16), ADD COLUMN IF NOT EXISTS paidAt DATETIME NULL, ADD INDEX IF NOT EXISTS idx_q_paid (paidAt)');
        expect(ddlSent(srv.sent)).toEqual(['ALTER TABLE quotation ADD COLUMN paidAt DATETIME NULL, ADD INDEX idx_q_paid (paidAt)']);
        expect(srv.columns.get('quotation')!.has('paidAt')).toBe(true);
        // Second boot: everything exists, so nothing is altered at all.
        srv.sent.length = 0;
        const again = await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS status VARCHAR(16), ADD COLUMN IF NOT EXISTS paidAt DATETIME NULL, ADD INDEX IF NOT EXISTS idx_q_paid (paidAt)');
        expect(ddlSent(srv.sent)).toEqual([]);
        expect(again).toMatchObject({ affectedRows: 0 });
    });

    it('CREATE INDEX IF NOT EXISTS and DROP INDEX IF EXISTS … ON', async () => {
        const srv = fakeServer('8.0.36-28.1'); // Percona-style version string: still MySQL
        const db = createDbAdapter(srv.raw);
        await db.query('CREATE INDEX IF NOT EXISTS idx_cg_payment_txn ON payment (`transactionId`)');
        await db.query('CREATE INDEX IF NOT EXISTS idx_cg_payment_txn ON payment (`transactionId`)');
        await db.query('DROP INDEX IF EXISTS idx_cg_payment_txn ON payment');
        await db.query('DROP INDEX IF EXISTS idx_cg_payment_txn ON payment');
        expect(ddlSent(srv.sent)).toEqual(['CREATE INDEX idx_cg_payment_txn ON payment (`transactionId`)', 'DROP INDEX idx_cg_payment_txn ON payment']);
    });

    it('DROP/MODIFY/CHANGE IF EXISTS run only when the column is there', async () => {
        const srv = fakeServer('8.4.13');
        const db = createDbAdapter(srv.raw);
        await db.query('ALTER TABLE quotation DROP COLUMN IF EXISTS legacy, MODIFY COLUMN IF EXISTS status VARCHAR(32) NOT NULL, CHANGE COLUMN IF EXISTS gone other INT');
        expect(ddlSent(srv.sent)).toEqual(['ALTER TABLE quotation MODIFY COLUMN status VARCHAR(32) NOT NULL']);
    });

    it('keeps unguarded clauses, and skips an ALTER left with only ALGORITHM/LOCK options', async () => {
        const srv = fakeServer('8.4.13');
        const db = createDbAdapter(srv.raw);
        await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS status VARCHAR(16), ALGORITHM=INPLACE, LOCK=NONE');
        expect(ddlSent(srv.sent)).toEqual([]);
        await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS status VARCHAR(16), MODIFY COLUMN id BIGINT');
        expect(ddlSent(srv.sent)).toEqual(['ALTER TABLE quotation MODIFY COLUMN id BIGINT']);
    });

    it('asks the server once, and only when a MariaDB-only statement comes along', async () => {
        const srv = fakeServer('8.4.13');
        const db = createDbAdapter(srv.raw);
        await db.query('SELECT 1 FROM quotation WHERE EXISTS (SELECT 1)');
        expect(srv.sent.filter(s => /VERSION/.test(s.sql))).toHaveLength(0);
        await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS a INT');
        await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS b INT');
        expect(srv.sent.filter(s => /VERSION/.test(s.sql))).toHaveLength(1);
        expect(await db.flavour!()).toBe('mysql');
    });

    it('a concurrent start that adds the column first is tolerated (check again, retry once)', async () => {
        const srv = fakeServer('8.4.13');
        const db = createDbAdapter(srv.raw);
        srv.failNext(1060); // ER_DUP_FIELDNAME: another process added it between the check and the ALTER
        srv.columns.get('quotation')!.delete('status');
        const origQuery = srv.raw.query.bind(srv.raw);
        let alters = 0;
        srv.raw.query = async (sql: string, params?: any[]) => {
            if (/^ALTER/.test(sql) && ++alters === 1) srv.columns.get('quotation')!.add('status');
            return origQuery(sql, params);
        };
        await expect(db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS status VARCHAR(16)')).resolves.toMatchObject({ affectedRows: 0 });
    });

    it('other errors are thrown', async () => {
        const srv = fakeServer('8.4.13');
        const db = createDbAdapter(srv.raw);
        srv.failNext(1146); // table doesn't exist
        await expect(db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS z INT')).rejects.toThrow(/1146/);
    });
});

describe('MariaDB and Postgres stay byte-identical', () => {
    const statements = [
        'ALTER TABLE quotation ADD COLUMN IF NOT EXISTS paidAt DATETIME NULL',
        'ALTER TABLE fraud_log ADD INDEX IF NOT EXISTS idx_fraud_log_created (createdAt)',
        'CREATE INDEX IF NOT EXISTS idx_cg_payment_txn ON payment (`transactionId`)',
        'SELECT `a` FROM `order` WHERE x = ? AND createdAt > DATE_SUB(NOW(), INTERVAL ? DAY)',
    ];
    it('MariaDB behind TypeORM type "mysql" or "mariadb": every statement is sent unchanged', async () => {
        for (const type of ['mysql', 'mariadb']) {
            const srv = fakeServer('12.2.2-MariaDB-ubu2404-log', type);
            const db = createDbAdapter(srv.raw);
            for (const sql of statements) await db.query(sql, [1, 2]);
            expect(srv.sent.filter(s => !/^SELECT VERSION/.test(s.sql))).toEqual(statements.map(sql => ({ sql, params: [1, 2] })));
            expect(await db.flavour!()).toBe('mariadb');
        }
    });
    it('sql.js / SQLite: passthrough without asking for a version', async () => {
        const srv = fakeServer('n/a', 'sqljs');
        const db = createDbAdapter(srv.raw);
        await db.query(statements[0]);
        expect(srv.sent).toEqual([{ sql: statements[0], params: undefined }]);
        expect(await db.flavour!()).toBe('other');
    });
    it('Postgres: translation unchanged, no version probe', async () => {
        const sent: string[] = [];
        const db = createDbAdapter({ options: { type: 'postgres' }, query: async (s: string) => { sent.push(s); return []; } });
        await db.query('ALTER TABLE quotation ADD COLUMN IF NOT EXISTS paidAt DATETIME NULL');
        await db.query('ALTER TABLE fraud_log ADD INDEX IF NOT EXISTS idx_fraud_log_created (createdAt)');
        expect(sent).toEqual([
            'ALTER TABLE quotation ADD COLUMN IF NOT EXISTS paidAt TIMESTAMP NULL',
            'CREATE INDEX IF NOT EXISTS idx_fraud_log_created ON fraud_log (createdAt)',
        ]);
        expect(await db.flavour!()).toBe('postgres');
    });
    it('a failed version probe passes the statement through and asks again next time', async () => {
        let probes = 0;
        const sent: string[] = [];
        const db = createDbAdapter({ options: { type: 'mysql' }, query: async (s: string) => { if (/VERSION/.test(s)) { probes++; throw new Error('gone away'); } sent.push(s); return {}; } });
        await db.query(statements[0]);
        await db.query(statements[0]);
        expect(sent).toEqual([statements[0], statements[0]]);
        expect(probes).toBe(2);
    });
});

describe('Postgres ids come back as numbers, as on MySQL / MariaDB', () => {
    const pg = (rows: any) => createDbAdapter({ options: { type: 'postgres' }, query: async () => rows });

    it('an id from a BIGSERIAL column (a string from pg) is a number when it fits one', async () => {
        const rows = await pg([{ id: '12', visitorid: '123', amountminor: '900' }]).query('SELECT id, visitorId, amountMinor FROM t');
        expect(rows).toEqual([{ id: 12, visitorId: '123', amountMinor: '900' }]);
    });

    it('leaves ids that do not fit, and ids that are not plain integers, alone', async () => {
        const rows = await pg([{ id: '9007199254740993' }, { id: 'a1b2' }, { id: '007' }, { id: 5 }, { id: null }]).query('SELECT id FROM t');
        expect(rows.map((r: any) => r.id)).toEqual(['9007199254740993', 'a1b2', '007', 5, null]);
    });

    it('the emulated insertId is a number', async () => {
        const res = await pg([{ id: '41' }]).query('INSERT INTO t (a) VALUES (?)', [1], { needInsertId: true });
        expect(res.insertId).toBe(41);
    });

    it('UPDATE / DELETE pairs pass through untouched', async () => {
        const pair = [[], 3];
        expect(await pg(pair).query('DELETE FROM t WHERE a = ?', [1])).toEqual([[], 3]);
    });
});
