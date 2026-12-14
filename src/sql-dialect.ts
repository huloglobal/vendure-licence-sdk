// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * SQL dialect adapter — lets every HULO plugin run its (historically
 * MySQL-flavoured) raw SQL unchanged on PostgreSQL.
 *
 * The plugins own a closed corpus of hand-written queries, all funnelled
 * through `TransactionalConnection.rawConnection.query()`. Rather than
 * fork 200+ call sites per dialect, `createDbAdapter()` wraps the
 * connection and `translateSql()` rewrites each statement on the fly for
 * Postgres. On MariaDB everything passes through byte-identical, so
 * existing installs see zero behavioural change.
 *
 * MySQL 8 shares the 'mysql' dialect but rejects MariaDB's `IF [NOT] EXISTS`
 * forms of ALTER TABLE, CREATE INDEX and DROP INDEX. The adapter asks the
 * server once (`SELECT VERSION()`, only when such a statement comes along)
 * and on MySQL runs each guarded clause as an information_schema check
 * followed by the plain statement (`planMysqlDdl`).
 *
 * The translator intentionally supports only the constructs the plugins
 * use — it is not a general SQL transpiler. Every construct it handles
 * is covered by unit tests, and the per-plugin corpus tests assert that
 * no untranslated MySQL-ism survives.
 */

export type SqlDialect = 'mysql' | 'postgres';

/** Resolve the dialect from a TypeORM DataSource / connection options. */
export function dialectOf(conn: { options?: { type?: string } }): SqlDialect {
    const t = String(conn?.options?.type || '').toLowerCase();
    return t === 'postgres' || t === 'cockroachdb' ? 'postgres' : 'mysql';
}

export interface TranslateOptions {
    /**
     * Conflict target for `INSERT … ON DUPLICATE KEY UPDATE` statements —
     * the column list of the table's PRIMARY KEY / unique constraint,
     * e.g. `['channelId']`. Required (on Postgres) for statements that
     * use ON DUPLICATE KEY UPDATE; ignored everywhere else.
     */
    conflictColumns?: string[];
    /**
     * The call site reads `result.insertId` (MySQL OkPacket). On Postgres
     * the adapter appends `RETURNING id` and returns `{ insertId }`.
     */
    needInsertId?: boolean;
    /**
     * The call site reads `result.affectedRows`. On Postgres the adapter
     * appends `RETURNING 1` and returns `{ affectedRows }`.
     */
    needAffected?: boolean;
}

/** `?` placeholders → `$1…$n` (Postgres). Skips quoted strings. */
function numberPlaceholders(sql: string): string {
    let n = 0;
    let out = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        if (ch === "'" && !inDouble) {
            // '' escapes a quote inside a string literal
            if (inSingle && sql[i + 1] === "'") { out += "''"; i++; continue; }
            inSingle = !inSingle;
        } else if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
        } else if (ch === '?' && !inSingle && !inDouble) {
            out += `$${++n}`;
            continue;
        }
        out += ch;
    }
    return out;
}

/** Map MySQL column types in DDL to their Postgres equivalents. */
function translateDdlTypes(sql: string): string {
    return sql
        .replace(/\b(INT|BIGINT|INTEGER)\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi, 'BIGSERIAL PRIMARY KEY')
        .replace(/\bAUTO_INCREMENT\b/gi, '') // safety net if pattern above missed
        .replace(/\bTINYINT(\(\d+\))?\b/gi, 'SMALLINT')
        .replace(/\bDATETIME(\(\d+\))?\b/gi, 'TIMESTAMP')
        .replace(/\b(MEDIUMTEXT|LONGTEXT)\b/gi, 'TEXT')
        .replace(/\bDOUBLE\b/gi, 'DOUBLE PRECISION')
        // Postgres has no ON UPDATE auto-touch; callers set updatedAt explicitly.
        .replace(/\s+ON\s+UPDATE\s+CURRENT_TIMESTAMP(\(\d*\))?/gi, '')
        // Inline ENUM('a','b') columns → VARCHAR (the app validates values).
        .replace(/\bENUM\s*\((?:\s*'[^']*'\s*,?)+\)/gi, 'VARCHAR(32)');
}

/**
 * Postgres has no inline `INDEX idx_name (cols)` inside CREATE TABLE —
 * lift them out into trailing `CREATE INDEX IF NOT EXISTS` statements.
 * (The adapter splits multi-statement strings before executing.)
 */
function extractInlineIndexes(sql: string): string {
    const m = sql.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_"]+)/i);
    if (!m) return sql;
    const table = m[1].replace(/"/g, '');
    const indexes: string[] = [];
    // The INDEX/KEY keyword must start a table-element (after a comma or
    // newline) — otherwise column names ending in "Key" get eaten.
    let out = sql.replace(/(,|\n)\s*(UNIQUE\s+)?(?:INDEX|KEY)\s+([A-Za-z0-9_]+)\s*\(([^)]+)\)/g,
        (_all, _lead, unique, name, cols) => {
            indexes.push(
                `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${name} ON ${table} (${cols})`,
            );
            return '';
        });
    if (!indexes.length) return sql;
    return out + ';\n' + indexes.join(';\n');
}

/** `a=VALUES(a), b=VALUES(b)` → `a=EXCLUDED.a, b=EXCLUDED.b` */
function translateUpsert(sql: string, conflictColumns?: string[]): string {
    return sql.replace(/ON\s+DUPLICATE\s+KEY\s+UPDATE\s+([\s\S]+)$/i, (_all, assignments: string) => {
        if (!conflictColumns?.length) {
            throw new Error(
                'translateSql: ON DUPLICATE KEY UPDATE needs conflictColumns on Postgres — pass { conflictColumns: [...] }',
            );
        }
        const converted = assignments.replace(/VALUES\s*\(\s*([A-Za-z0-9_"]+)\s*\)/gi, 'EXCLUDED.$1');
        return `ON CONFLICT (${conflictColumns.join(', ')}) DO UPDATE SET ${converted}`;
    });
}

/** Translate one MySQL-flavoured statement to Postgres. */
export function translateSql(sql: string, dialect: SqlDialect, opts?: TranslateOptions): string {
    if (dialect !== 'postgres') return sql;
    let out = sql;

    // Identifier quoting: backticks → double quotes.
    out = out.replace(/`([^`]*)`/g, '"$1"');

    // INSERT IGNORE → ON CONFLICT DO NOTHING (appended before any trailing ;)
    if (/INSERT\s+IGNORE\s+INTO/i.test(out)) {
        out = out.replace(/INSERT\s+IGNORE\s+INTO/i, 'INSERT INTO');
        out = out.replace(/;?\s*$/, ' ON CONFLICT DO NOTHING');
    }

    // ON DUPLICATE KEY UPDATE → ON CONFLICT … DO UPDATE SET …
    if (/ON\s+DUPLICATE\s+KEY\s+UPDATE/i.test(out)) {
        out = translateUpsert(out, opts?.conflictColumns);
    }

    // NOW(3) / NOW(6) fractional-seconds precision → plain NOW().
    out = out.replace(/\bNOW\s*\(\s*\d+\s*\)/gi, 'NOW()');

    // Date arithmetic. Every plugin use is DATE_SUB/DATE_ADD(<expr>, INTERVAL <n|?> <unit>).
    const UNIT_MAP: Record<string, string> = {
        SECOND: 'secs', MINUTE: 'mins', HOUR: 'hours', DAY: 'days', WEEK: 'weeks', MONTH: 'months', YEAR: 'years',
    };
    out = out.replace(
        /DATE_(SUB|ADD)\s*\(\s*([^,()]+(?:\([^()]*\))?)\s*,\s*INTERVAL\s+(\?|\d+)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|YEAR)\s*\)/gi,
        (_all, op, base, amount, unit) => {
            const sign = /SUB/i.test(op) ? '-' : '+';
            const fn = UNIT_MAP[unit.toUpperCase()];
            return `(${base.trim()} ${sign} make_interval(${fn} => ${amount === '?' ? '?' : Number(amount)}))`;
        },
    );

    // Expression matcher tolerating string literals and parens nested three
    // deep — enough for compositions like STRING_AGG((url)::text, '|' …).
    const ATOM = "[^(),']|'(?:[^']|'')*'";
    const D1 = `(?:${ATOM}|,)`;
    const P1 = `\\((?:${D1})*\\)`;
    const D2 = `(?:${ATOM}|,|${P1})`;
    const P2 = `\\((?:${D2})*\\)`;
    const EXPR = `(?:${ATOM}|${P2})+?`; // no bare top-level commas: they separate args

    // GROUP_CONCAT — full form first: GROUP_CONCAT(expr ORDER BY o [ASC|DESC] SEPARATOR 'sep')
    out = out.replace(
        new RegExp(
            `GROUP_CONCAT\\s*\\(\\s*(${EXPR})\\s+ORDER\\s+BY\\s+([A-Za-z0-9_."]+(?:\\s+(?:ASC|DESC))?)\\s+SEPARATOR\\s+('(?:[^']|'')*')\\s*\\)`,
            'gi',
        ),
        'STRING_AGG(($1)::text, $3 ORDER BY $2)',
    );
    out = out.replace(
        new RegExp(`GROUP_CONCAT\\s*\\(\\s*DISTINCT\\s+(${EXPR})\\s*\\)`, 'gi'),
        "STRING_AGG(DISTINCT ($1)::text, ',')",
    );
    out = out.replace(
        new RegExp(`GROUP_CONCAT\\s*\\(\\s*(${EXPR})\\s*\\)`, 'gi'),
        "STRING_AGG(($1)::text, ',')",
    );

    // SUBSTRING_INDEX(a, 'd', ±1) → split_part(a, 'd', ±1). All plugin uses
    // are n = 1 or -1, where the two functions agree (PG ≥14 for negative n).
    // Innermost-first so nested SUBSTRING_INDEX(SUBSTRING_INDEX(…)) resolves.
    const SUBIDX = new RegExp(
        `SUBSTRING_INDEX\\s*\\(\\s*(${EXPR})\\s*,\\s*('(?:[^']|'')*')\\s*,\\s*(-?1)\\s*\\)`,
        'gi',
    );
    for (let guard = 0; guard < 5 && /SUBSTRING_INDEX/i.test(out); guard++) {
        const before = out;
        out = out.replace(SUBIDX, 'split_part($1, $2, $3)');
        if (out === before) break;
    }

    // IF(cond, a, b) → CASE WHEN cond THEN a ELSE b END (simple 3-arg form).
    out = out.replace(
        /\bIF\s*\(\s*([^,()]+(?:\([^()]*\))?[^,()]*)\s*,\s*('(?:[^']|'')*'|[^,()]+)\s*,\s*('(?:[^']|'')*'|[^,()]+)\s*\)/gi,
        'CASE WHEN $1 THEN $2 ELSE $3 END',
    );

    // CAST(x AS UNSIGNED/SIGNED) → BIGINT.
    out = out.replace(/\bAS\s+UNSIGNED\b/gi, 'AS BIGINT').replace(/\bAS\s+SIGNED\b/gi, 'AS BIGINT');

    // TIMESTAMPDIFF(SECOND, a, b) → EXTRACT(EPOCH FROM (b - a))::int
    out = out.replace(
        /TIMESTAMPDIFF\s*\(\s*SECOND\s*,\s*([A-Za-z0-9_."]+(?:\([^()]*\))?)\s*,\s*([A-Za-z0-9_."]+(?:\([^()]*\))?)\s*\)/gi,
        '(EXTRACT(EPOCH FROM ($2 - $1)))::int',
    );

    // Aggregates: node-postgres returns COUNT/SUM as strings (int8/numeric).
    // The plugins do arithmetic on them, so cast to native JS-safe types.
    out = out.replace(/\bCOUNT\s*\(\s*(\*|DISTINCT\s+[A-Za-z0-9_."]+|[A-Za-z0-9_."]+)\s*\)/gi, 'COUNT($1)::int');
    out = out.replace(/\bSUM\s*\(\s*([^()]+(?:\([^()]*\))?)\s*\)/gi, 'SUM($1)::float8');
    // Guard against double-casting when a query already casts.
    out = out.replace(/::int::int/g, '::int').replace(/::float8::float8/g, '::float8');

    // MySQL allows alias-qualified columns in UPDATE … SET (SET ac.x = …);
    // Postgres requires them unqualified. Strip the alias inside the SET list.
    out = out.replace(
        /(UPDATE\s+"?[A-Za-z0-9_]+"?\s+([A-Za-z][A-Za-z0-9_]*)\s+SET\s+)([\s\S]*?)(\s+WHERE\s|$)/i,
        (_all, head, alias, setList, tail) =>
            head + setList.replace(new RegExp(`\\b${alias}\\.`, 'g'), '') + tail,
    );

    // MySQL's DELETE … ORDER BY … LIMIT n has no direct Postgres form —
    // emulate with a ctid subselect (arbitrary-order DELETE … LIMIT too).
    out = out.replace(
        /DELETE\s+FROM\s+("?[A-Za-z0-9_]+"?)\s+ORDER\s+BY\s+("?[A-Za-z0-9_]+"?(?:\s+(?:ASC|DESC))?)\s+LIMIT\s+(\?|\d+)/gi,
        'DELETE FROM $1 WHERE ctid IN (SELECT ctid FROM $1 ORDER BY $2 LIMIT $3)',
    );

    // DDL type mapping + inline index extraction.
    if (/CREATE\s+TABLE/i.test(out)) {
        out = translateDdlTypes(out);
        out = extractInlineIndexes(out);
    }
    if (/ALTER\s+TABLE/i.test(out)) {
        out = translateDdlTypes(out);
        // ALTER TABLE t ADD INDEX name (cols) has no Postgres form.
        out = out.replace(
            /ALTER\s+TABLE\s+("?[A-Za-z0-9_]+"?)\s+ADD\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)\s*\(([^)]+)\)/gi,
            (_all, table, unique, _ifne, name, cols) =>
                `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${name} ON ${table} (${cols})`,
        );
    }

    // Placeholders last, so every ? added/kept above gets numbered.
    out = numberPlaceholders(out);
    return out;
}

/**
 * Server behind a connection. TypeORM's `type: 'mysql'` is often pointed at
 * MariaDB (and `'mariadb'` at MySQL), so the MySQL family is told apart by
 * asking the server (`SELECT VERSION()` contains "MariaDB").
 */
export type DbFlavour = 'mariadb' | 'mysql' | 'postgres' | 'other';

/**
 * DDL that MariaDB accepts and MySQL 8 rejects with a syntax error:
 * `ADD [COLUMN] IF NOT EXISTS`, `ADD [UNIQUE] INDEX|KEY IF NOT EXISTS`,
 * `CREATE [UNIQUE] INDEX IF NOT EXISTS`, `DROP [COLUMN|INDEX|KEY|FOREIGN KEY|CONSTRAINT] IF EXISTS`,
 * `DROP INDEX IF EXISTS … ON t`, `MODIFY|CHANGE [COLUMN] IF EXISTS`.
 * (`CREATE TABLE IF NOT EXISTS` and `DROP TABLE IF EXISTS` work everywhere.)
 */
const MARIADB_ONLY_DDL =
    /\b(?:ADD|DROP|MODIFY|CHANGE)\s+(?:COLUMN\s+|(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?(?:INDEX|KEY)\s+|UNIQUE\s+|FOREIGN\s+KEY\s+|CONSTRAINT\s+)?IF\s+(?:NOT\s+)?EXISTS\b|\bCREATE\s+(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?INDEX\s+IF\s+NOT\s+EXISTS\b/i;

/** True when `sql` uses DDL that only MariaDB (and Postgres) accept, i.e. MySQL needs it rewritten. */
export function isMariaDbOnlyDdl(sql: string): boolean {
    return MARIADB_ONLY_DDL.test(stripLiterals(sql));
}

/** Blank out string literals and comments so keyword tests don't fire on data. */
function stripLiterals(sql: string): string {
    return sql
        .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/(--|#)[^\n]*/g, ' ');
}

/** A MySQL-safe stand-in for one `IF [NOT] EXISTS` clause: run `clause` only if the object is absent/present. */
export interface MysqlDdlGuard {
    object: 'column' | 'index' | 'foreignKey' | 'constraint';
    /** Name of the column, index or constraint the clause adds or removes. */
    name: string;
    /** `absent`: run when the object does not exist (ADD); `present`: run when it does (DROP, MODIFY, CHANGE). */
    runWhen: 'absent' | 'present';
}

export interface MysqlDdlPlan {
    /** Table the statement works on (schema `undefined` = the connection's database). */
    table: { schema?: string; name: string };
    /** The statement's clauses; guarded ones carry their MySQL-safe text without `IF [NOT] EXISTS`. */
    clauses: Array<{ text: string; guard?: MysqlDdlGuard }>;
    /** Builds the plain statement from the clauses that still need to run. */
    build(clauses: string[]): string;
}

const IDENT = '(?:`[^`]+`|"[^"]+"|[A-Za-z0-9_$]+)';
const QUALIFIED = `${IDENT}(?:\\s*\\.\\s*${IDENT})?`;

function unquoteIdent(id: string): string {
    const t = id.trim();
    return /^[`"].*[`"]$/.test(t) ? t.slice(1, -1) : t;
}

function parseTable(ref: string): { schema?: string; name: string } {
    const parts = ref.split(/\s*\.\s*(?=(?:`|"|[A-Za-z0-9_$]))/);
    return parts.length === 2 ? { schema: unquoteIdent(parts[0]), name: unquoteIdent(parts[1]) } : { name: unquoteIdent(ref) };
}

/** Split an ALTER TABLE clause list on top-level commas (not inside parentheses, quotes or backticks). */
function splitClauses(list: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;
    for (let i = 0; i < list.length; i++) {
        const ch = list[i];
        if (quote) {
            if (ch === '\\' && quote !== '`') { i++; continue; }
            if (ch === quote) {
                if (list[i + 1] === quote) { i++; continue; }
                quote = null;
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') quote = ch;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ',' && depth === 0) {
            out.push(list.slice(start, i).trim());
            start = i + 1;
        }
    }
    out.push(list.slice(start).trim());
    return out.filter(Boolean);
}

/** One ALTER TABLE clause → its guard and plain text, or no guard when it has no `IF [NOT] EXISTS`. */
function guardClause(clause: string): { text: string; guard?: MysqlDdlGuard } {
    let m: RegExpMatchArray | null;
    // ADD [COLUMN] IF NOT EXISTS col <definition>
    if ((m = clause.match(new RegExp(`^ADD\\s+(?:COLUMN\\s+)?IF\\s+NOT\\s+EXISTS\\s+(${IDENT})([\\s\\S]*)$`, 'i'))) && !/^\s*\(/.test(m[1])) {
        return { text: `ADD COLUMN ${m[1]}${m[2]}`, guard: { object: 'column', name: unquoteIdent(m[1]), runWhen: 'absent' } };
    }
    // ADD [UNIQUE|FULLTEXT|SPATIAL] INDEX|KEY IF NOT EXISTS name (cols)  /  ADD UNIQUE IF NOT EXISTS name (cols)
    if ((m = clause.match(new RegExp(`^ADD\\s+((?:UNIQUE|FULLTEXT|SPATIAL)\\s+)?((?:INDEX|KEY)\\s+)?IF\\s+NOT\\s+EXISTS\\s+(${IDENT})([\\s\\S]*)$`, 'i'))) && (m[1] || m[2])) {
        const kind = `${m[1] ? m[1].trim().toUpperCase() + ' ' : ''}${m[2] ? m[2].trim().toUpperCase() : 'INDEX'}`;
        return { text: `ADD ${kind} ${m[3]}${m[4]}`, guard: { object: 'index', name: unquoteIdent(m[3]), runWhen: 'absent' } };
    }
    // ADD CONSTRAINT sym FOREIGN KEY IF NOT EXISTS … / ADD FOREIGN KEY IF NOT EXISTS name (…) REFERENCES …
    if ((m = clause.match(new RegExp(`^ADD\\s+CONSTRAINT\\s+(${IDENT})\\s+FOREIGN\\s+KEY\\s+IF\\s+NOT\\s+EXISTS\\s+([\\s\\S]*)$`, 'i')))) {
        return { text: `ADD CONSTRAINT ${m[1]} FOREIGN KEY ${m[2]}`, guard: { object: 'foreignKey', name: unquoteIdent(m[1]), runWhen: 'absent' } };
    }
    if ((m = clause.match(new RegExp(`^ADD\\s+FOREIGN\\s+KEY\\s+IF\\s+NOT\\s+EXISTS\\s+(${IDENT})\\s*(\\([\\s\\S]*)$`, 'i')))) {
        return { text: `ADD CONSTRAINT ${m[1]} FOREIGN KEY ${m[2]}`, guard: { object: 'foreignKey', name: unquoteIdent(m[1]), runWhen: 'absent' } };
    }
    // DROP FOREIGN KEY IF EXISTS sym
    if ((m = clause.match(new RegExp(`^DROP\\s+FOREIGN\\s+KEY\\s+IF\\s+EXISTS\\s+(${IDENT})\\s*$`, 'i')))) {
        return { text: `DROP FOREIGN KEY ${m[1]}`, guard: { object: 'foreignKey', name: unquoteIdent(m[1]), runWhen: 'present' } };
    }
    // DROP CONSTRAINT IF EXISTS sym (MySQL 8.0.19+)
    if ((m = clause.match(new RegExp(`^DROP\\s+CONSTRAINT\\s+IF\\s+EXISTS\\s+(${IDENT})\\s*$`, 'i')))) {
        return { text: `DROP CONSTRAINT ${m[1]}`, guard: { object: 'constraint', name: unquoteIdent(m[1]), runWhen: 'present' } };
    }
    // DROP INDEX|KEY IF EXISTS name
    if ((m = clause.match(new RegExp(`^DROP\\s+(?:INDEX|KEY)\\s+IF\\s+EXISTS\\s+(${IDENT})\\s*$`, 'i')))) {
        return { text: `DROP INDEX ${m[1]}`, guard: { object: 'index', name: unquoteIdent(m[1]), runWhen: 'present' } };
    }
    // DROP [COLUMN] IF EXISTS col
    if ((m = clause.match(new RegExp(`^DROP\\s+(?:COLUMN\\s+)?IF\\s+EXISTS\\s+(${IDENT})\\s*$`, 'i')))) {
        return { text: `DROP COLUMN ${m[1]}`, guard: { object: 'column', name: unquoteIdent(m[1]), runWhen: 'present' } };
    }
    // MODIFY [COLUMN] IF EXISTS col <definition>
    if ((m = clause.match(new RegExp(`^MODIFY\\s+(?:COLUMN\\s+)?IF\\s+EXISTS\\s+(${IDENT})([\\s\\S]*)$`, 'i')))) {
        return { text: `MODIFY COLUMN ${m[1]}${m[2]}`, guard: { object: 'column', name: unquoteIdent(m[1]), runWhen: 'present' } };
    }
    // CHANGE [COLUMN] IF EXISTS old new <definition>
    if ((m = clause.match(new RegExp(`^CHANGE\\s+(?:COLUMN\\s+)?IF\\s+EXISTS\\s+(${IDENT})(\\s+[\\s\\S]*)$`, 'i')))) {
        return { text: `CHANGE COLUMN ${m[1]}${m[2]}`, guard: { object: 'column', name: unquoteIdent(m[1]), runWhen: 'present' } };
    }
    return { text: clause };
}

/**
 * Plan a MariaDB-only DDL statement for MySQL: every `IF [NOT] EXISTS`
 * clause becomes an information_schema check plus the plain clause.
 * Returns `null` for statements that need no rewrite, and throws for
 * MariaDB-only DDL in a form this planner does not know (so a new
 * construct fails loudly in tests instead of silently on MySQL hosts).
 */
export function planMysqlDdl(sql: string): MysqlDdlPlan | null {
    if (!isMariaDbOnlyDdl(sql)) return null;
    const body = sql.trim().replace(/;\s*$/, '');
    let m: RegExpMatchArray | null;
    // CREATE [UNIQUE|FULLTEXT|SPATIAL] INDEX IF NOT EXISTS name [USING t] ON tbl (cols) [options]
    if ((m = body.match(new RegExp(`^CREATE\\s+((?:UNIQUE|FULLTEXT|SPATIAL)\\s+)?INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+(${IDENT})(\\s+USING\\s+\\w+)?\\s+ON\\s+(${QUALIFIED})\\s*([\\s\\S]*)$`, 'i')))) {
        const [, kind, name, using, table, rest] = m;
        const text = `CREATE ${kind ? kind.trim().toUpperCase() + ' ' : ''}INDEX ${name}${using || ''} ON ${table} ${rest}`.trim();
        return {
            table: parseTable(table),
            clauses: [{ text, guard: { object: 'index', name: unquoteIdent(name), runWhen: 'absent' } }],
            build: clauses => clauses[0],
        };
    }
    // DROP INDEX IF EXISTS name ON tbl
    if ((m = body.match(new RegExp(`^DROP\\s+INDEX\\s+IF\\s+EXISTS\\s+(${IDENT})\\s+ON\\s+(${QUALIFIED})\\s*([\\s\\S]*)$`, 'i')))) {
        const [, name, table, rest] = m;
        return {
            table: parseTable(table),
            clauses: [{ text: `DROP INDEX ${name} ON ${table} ${rest}`.trim(), guard: { object: 'index', name: unquoteIdent(name), runWhen: 'present' } }],
            build: clauses => clauses[0],
        };
    }
    // ALTER [ONLINE|IGNORE] TABLE tbl clause[, clause …]
    if ((m = body.match(new RegExp(`^(ALTER\\s+(?:(?:ONLINE|IGNORE)\\s+)*TABLE)\\s+(${QUALIFIED})\\s+([\\s\\S]+)$`, 'i')))) {
        const [, head, table, list] = m;
        const clauses = splitClauses(list).map(guardClause);
        const stray = clauses.find(c => !c.guard && isMariaDbOnlyDdl(c.text));
        if (stray) throw new Error(`planMysqlDdl: unsupported MariaDB-only clause for MySQL: ${stray.text}`);
        return { table: parseTable(table), clauses, build: kept => `${head} ${table} ${kept.join(', ')}` };
    }
    throw new Error(`planMysqlDdl: unsupported MariaDB-only DDL for MySQL: ${body.slice(0, 200)}`);
}

/** Table options that are not changes on their own (`ALGORITHM=…`, `LOCK=…`). */
const OPTION_ONLY_CLAUSE = /^(?:ALGORITHM|LOCK)\s*=?\s*\w+$/i;

/** Errors MySQL raises when another process made (or removed) the object between our check and the ALTER. */
const DDL_RACE_ERRNO = new Set([1060 /* dup column */, 1061 /* dup key name */, 1091 /* can't drop: doesn't exist */, 1054 /* unknown column */, 1826 /* dup FK name */, 3822 /* dup check constraint */]);

/** The result a skipped statement returns: what MySQL answers for a DDL statement that changed nothing. */
const NOOP_DDL_RESULT = Object.freeze({ fieldCount: 0, affectedRows: 0, insertId: 0, info: '', serverStatus: 2, warningStatus: 0, changedRows: 0 });

async function objectExists(
    raw: { query(sql: string, params?: any[]): Promise<any> },
    table: { schema?: string; name: string },
    guard: MysqlDdlGuard,
): Promise<boolean> {
    const schema = table.schema ? '?' : 'DATABASE()';
    const scopeParams = table.schema ? [table.schema] : [];
    let sql: string;
    switch (guard.object) {
        case 'column':
            sql = `SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${schema} AND LOWER(TABLE_NAME) = LOWER(?) AND LOWER(COLUMN_NAME) = LOWER(?)`;
            break;
        case 'index':
            sql = `SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ${schema} AND LOWER(TABLE_NAME) = LOWER(?) AND LOWER(INDEX_NAME) = LOWER(?)`;
            break;
        case 'foreignKey':
            sql = `SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ${schema} AND LOWER(TABLE_NAME) = LOWER(?) AND LOWER(CONSTRAINT_NAME) = LOWER(?) AND CONSTRAINT_TYPE = 'FOREIGN KEY'`;
            break;
        default:
            sql = `SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ${schema} AND LOWER(TABLE_NAME) = LOWER(?) AND LOWER(CONSTRAINT_NAME) = LOWER(?)`;
    }
    const rows = await raw.query(sql, [...scopeParams, table.name, guard.name]);
    return Number(rows?.[0]?.n ?? rows?.[0]?.N ?? 0) > 0;
}

/** Run a planned statement on MySQL: check each guarded clause, then one plain statement with what is still needed. */
async function runMysqlDdlPlan(
    raw: { query(sql: string, params?: any[]): Promise<any> },
    plan: MysqlDdlPlan,
    params?: any[],
): Promise<any> {
    for (let attempt = 0; ; attempt++) {
        const kept: string[] = [];
        let changes = false;
        for (const c of plan.clauses) {
            if (!c.guard) {
                kept.push(c.text);
                if (!OPTION_ONLY_CLAUSE.test(c.text)) changes = true;
                continue;
            }
            const exists = await objectExists(raw, plan.table, c.guard);
            if (exists === (c.guard.runWhen === 'present')) {
                kept.push(c.text);
                changes = true;
            }
        }
        if (!changes) return { ...NOOP_DDL_RESULT };
        try {
            return await raw.query(plan.build(kept), params);
        } catch (e: any) {
            const errno = Number(e?.errno ?? e?.driverError?.errno);
            if (attempt === 0 && DDL_RACE_ERRNO.has(errno)) continue; // someone else got there first: check again
            throw e;
        }
    }
}

export interface DbAdapter {
    dialect: SqlDialect;
    query(sql: string, params?: any[], opts?: TranslateOptions): Promise<any>;
    /** Which server this is: asked once per connection (MySQL and MariaDB both use the 'mysql' dialect). */
    flavour?(): Promise<DbFlavour>;
}

/**
 * Postgres folds unquoted identifiers to lowercase, so `SELECT sessionId`
 * comes back as `row.sessionid` — but every plugin reads camelCase keys.
 * We restore them by harvesting the camelCase identifiers from the query
 * itself (plus every column name seen in translated DDL) and renaming the
 * lowercase row keys back. The corpus uses consistent spellings, so the
 * lower→camel mapping is unambiguous.
 */
const IDENTIFIER_MAP = new Map<string, string>(); // lower → original

function harvestIdentifiers(sql: string): void {
    for (const m of sql.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
        const tok = m[0];
        if (/[A-Z]/.test(tok) && /[a-z]/.test(tok)) {
            IDENTIFIER_MAP.set(tok.toLowerCase(), tok);
        }
    }
}

/**
 * The plugins' `INT AUTO_INCREMENT` ids become BIGSERIAL on Postgres, and pg returns int8 as a
 * string where MySQL / MariaDB return the INT as a number: an `id` (and an emulated `insertId`)
 * that fits a JS number comes back as one, so `row.id === 5` holds on every engine.
 */
const INT8_ID = /^(?:0|[1-9]\d{0,15})$/;
function numericId(v: unknown): unknown {
    return typeof v === 'string' && INT8_ID.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : v;
}

function restoreRowKeys(rows: any): any {
    if (!Array.isArray(rows)) return rows;
    return rows.map(row => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
        let changed = false;
        const out: any = {};
        for (const k of Object.keys(row)) {
            const camel = IDENTIFIER_MAP.get(k);
            const key = camel && camel !== k && !(camel in row) ? camel : k;
            const value = key === 'id' ? numericId(row[k]) : row[k];
            if (key !== k || value !== row[k]) changed = true;
            out[key] = value;
        }
        return changed ? out : row;
    });
}

/**
 * Wrap a TypeORM DataSource (`connection.rawConnection`) in a
 * dialect-translating `query()`. Multi-statement strings produced by the
 * translator (inline-index extraction) are split and run sequentially on
 * Postgres; the result of the FIRST statement is returned.
 */
const ADAPTER_CACHE = new WeakMap<object, DbAdapter>();

/** Memoized `createDbAdapter` — safe to call inline at every query site. */
export function adapterFor(rawConnection: {
    options?: { type?: string };
    query(sql: string, params?: any[]): Promise<any>;
}): DbAdapter {
    let a = ADAPTER_CACHE.get(rawConnection);
    if (!a) {
        a = createDbAdapter(rawConnection);
        ADAPTER_CACHE.set(rawConnection, a);
    }
    return a;
}

/** TypeORM drivers that speak SQLite (the e2e harness uses sql.js): no server to ask. */
const SQLITE_FAMILY = /^(sqljs|sqlite|better-sqlite3|capacitor|cordova|expo|nativescript|react-native)$/;

/** Cheap pre-filter before the full MariaDB-only DDL test (most statements are DML without EXISTS). */
const MAYBE_GUARDED_DDL = /\bEXISTS\b/i;

export function createDbAdapter(rawConnection: {
    options?: { type?: string };
    query(sql: string, params?: any[]): Promise<any>;
}): DbAdapter {
    const dialect = dialectOf(rawConnection);
    let flavourAnswer: Promise<DbFlavour> | null = null;
    const flavour = (): Promise<DbFlavour> => {
        if (dialect === 'postgres') return Promise.resolve('postgres');
        if (SQLITE_FAMILY.test(String(rawConnection?.options?.type || '').toLowerCase())) return Promise.resolve('other');
        if (!flavourAnswer) {
            const asking: Promise<DbFlavour> = Promise.resolve()
                .then(() => rawConnection.query('SELECT VERSION() AS v'))
                .then((rows: any) => {
                    const row = Array.isArray(rows) ? rows[0] : null;
                    const version = String(row?.v ?? (row ? Object.values(row)[0] : '') ?? '');
                    return /mariadb/i.test(version) ? 'mariadb' as const : 'mysql' as const;
                })
                .catch(() => {
                    flavourAnswer = null; // ask again next time; this statement passes through unchanged
                    return 'other' as const;
                });
            flavourAnswer = asking;
        }
        return flavourAnswer;
    };
    return {
        dialect,
        flavour,
        async query(sql: string, params?: any[], opts?: TranslateOptions): Promise<any> {
            if (dialect !== 'postgres') {
                // MySQL 8 rejects MariaDB's IF [NOT] EXISTS forms of ALTER TABLE / CREATE INDEX / DROP INDEX:
                // on MySQL they become information_schema checks plus the plain statement. MariaDB (and
                // everything else) gets the statement byte-identical, as before.
                if (MAYBE_GUARDED_DDL.test(sql) && isMariaDbOnlyDdl(sql) && (await flavour()) === 'mysql') {
                    const plan = planMysqlDdl(sql);
                    if (plan) return runMysqlDdlPlan(rawConnection, plan, params);
                }
                return rawConnection.query(sql, params);
            }
            harvestIdentifiers(sql);
            let translated = translateSql(sql, dialect, opts);
            if (/;\s*CREATE (UNIQUE )?INDEX/i.test(translated)) {
                const parts = translated.split(/;\s*(?=CREATE (?:UNIQUE )?INDEX)/i);
                const first = await rawConnection.query(parts[0], params);
                for (const extra of parts.slice(1)) {
                    await rawConnection.query(extra.replace(/;\s*$/, ''));
                }
                return first;
            }
            if (opts?.needInsertId || opts?.needAffected) {
                if (!/RETURNING/i.test(translated)) {
                    translated = translated.replace(/;?\s*$/, opts.needInsertId ? ' RETURNING id' : ' RETURNING 1');
                }
                const res = await rawConnection.query(translated, params);
                // TypeORM's Postgres driver answers UPDATE and DELETE with
                // [rows, rowCount] and every other statement with the rows,
                // so the pair's length (always 2) is not the row count.
                const pair = Array.isArray(res) && res.length === 2 && Array.isArray(res[0]) && typeof res[1] === 'number';
                const rows = pair ? res[0] : res;
                return {
                    insertId: numericId(rows?.[0]?.id),
                    affectedRows: pair ? res[1] : (Array.isArray(rows) ? rows.length : 0),
                };
            }
            return restoreRowKeys(await rawConnection.query(translated, params));
        },
    };
}
