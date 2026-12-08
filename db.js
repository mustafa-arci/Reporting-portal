// Database layer: the same async API on top of either
//   - Postgres  (online / Netlify): set NETLIFY_DATABASE_URL or DATABASE_URL  (e.g. a Neon connection string)
//   - SQLite    (local):            used when no database URL is set; file = data/portal.db
//   - PGlite    (tests only):       DATABASE_URL=pglite:  (in-memory Postgres)
// Queries are written once with "?" placeholders; for Postgres they become $1, $2, ...
//
//   await db.all(sql, [args])  -> rows
//   await db.get(sql, [args])  -> first row or undefined
//   await db.run(sql, [args])  -> { changes }
// Inserts that need the new id use "... RETURNING id" with db.get().

const path = require('path');
const fs = require('fs');

const DB_URL = process.env.NETLIFY_DATABASE_URL || process.env.DATABASE_URL || '';
const ROLE_CHECK = "role IN ('super_admin','director','asst_director','management','hr','team_lead','employee')";

// timestamps are stored as UTC text "YYYY-MM-DD HH:MM:SS" in both databases
const nowUtc = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const isUniqueError = (e) => !!e && (e.code === '23505' || /UNIQUE constraint|duplicate key/i.test(String(e.message)));
const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };
const clean = (args = []) => args.map((a) => (a === undefined ? null : a));

const PG_NOW = "to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')";
const PG_SCHEMA = `
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS companies (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${PG_NOW}
  );
  CREATE UNIQUE INDEX IF NOT EXISTS companies_name_uq ON companies (lower(name));
  CREATE TABLE IF NOT EXISTS departments (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL REFERENCES companies(id),
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    fields TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT ${PG_NOW}
  );
  CREATE UNIQUE INDEX IF NOT EXISTS departments_name_uq ON departments (company_id, lower(name));
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (${ROLE_CHECK}),
    company_id INTEGER REFERENCES companies(id),
    department_id INTEGER REFERENCES departments(id),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT ${PG_NOW}
  );
  CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email));
  CREATE TABLE IF NOT EXISTS reports (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    department_id INTEGER NOT NULL REFERENCES departments(id),
    report_date TEXT NOT NULL,
    data TEXT NOT NULL,
    fields_snapshot TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT ${PG_NOW},
    updated_at TEXT NOT NULL DEFAULT ${PG_NOW},
    UNIQUE (user_id, report_date)
  );
  CREATE INDEX IF NOT EXISTS idx_reports_dept_date ON reports (department_id, report_date);
  CREATE INDEX IF NOT EXISTS idx_reports_date ON reports (report_date);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pending_done (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    field_id TEXT NOT NULL,
    done_at TEXT NOT NULL DEFAULT ${PG_NOW},
    PRIMARY KEY (user_id, report_id, field_id)
  );
`;

const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS companies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS departments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id INTEGER NOT NULL REFERENCES companies(id),
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT DEFAULT '',
    fields TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (company_id, name)
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (${ROLE_CHECK}),
    company_id INTEGER REFERENCES companies(id),
    department_id INTEGER REFERENCES departments(id),
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    department_id INTEGER NOT NULL REFERENCES departments(id),
    report_date TEXT NOT NULL,
    data TEXT NOT NULL,
    fields_snapshot TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, report_date)
  );
  CREATE INDEX IF NOT EXISTS idx_reports_dept_date ON reports(department_id, report_date);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pending_done (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    field_id TEXT NOT NULL,
    done_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, report_id, field_id)
  );
`;

// ---------- Postgres (real server via "pg", or in-memory PGlite for tests) ----------
async function openPostgres(url, opts = {}) {
  const int8 = (v) => (v === null ? null : parseInt(v, 10)); // COUNT(*) etc. come back as numbers, not strings
  let q, exec, close;
  if (url.startsWith('pglite:')) {
    const testOnlyPackage = '@electric-sql/pglite'; // a variable, so Netlify's bundler doesn't try to include it
    const { PGlite } = await import(testOnlyPackage);
    const dir = url.slice('pglite:'.length);
    const pg = dir ? new PGlite(dir, { parsers: { 20: int8 } }) : new PGlite({ parsers: { 20: int8 } });
    q = async (sql, args) => { const r = await pg.query(toPg(sql), clean(args)); return { rows: r.rows, changes: r.affectedRows || 0 }; };
    exec = (sql) => pg.exec(sql);
    close = () => pg.close();
  } else {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, int8);
    const pool = new Pool({ connectionString: url, max: opts.max || 3, idleTimeoutMillis: 10000 });
    q = async (sql, args) => { const r = await pool.query(toPg(sql), clean(args)); return { rows: r.rows, changes: r.rowCount || 0 }; };
    exec = (sql) => pool.query(sql);
    close = () => pool.end();
  }
  await exec(PG_SCHEMA);
  return {
    dialect: 'postgres',
    all: async (sql, args) => (await q(sql, args)).rows,
    get: async (sql, args) => (await q(sql, args)).rows[0],
    run: async (sql, args) => ({ changes: (await q(sql, args)).changes }),
    exec, close,
  };
}

// ---------- SQLite (local file, the original setup) ----------
function openSqlite() {
  const { DatabaseSync } = require('node:sqlite');
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'portal.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  migrateSqlite(db);
  db.exec(SQLITE_SCHEMA);
  db.exec('PRAGMA foreign_keys = ON;');
  return {
    dialect: 'sqlite',
    all: async (sql, args) => db.prepare(sql).all(...clean(args)),
    get: async (sql, args) => db.prepare(sql).get(...clean(args)),
    run: async (sql, args) => ({ changes: Number(db.prepare(sql).run(...clean(args)).changes) }),
    exec: async (sql) => db.exec(sql),
    close: async () => db.close(),
    raw: db,
  };
}
// upgrades for SQLite files made by earlier versions of the portal
function migrateSqlite(db) {
  const columns = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (columns('departments').length && !columns('departments').includes('company_id')) {
    console.log('Upgrading database to multi-company version...');
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN;');
    try {
      db.exec('ALTER TABLE departments RENAME TO departments_v1; ALTER TABLE users RENAME TO users_v1;');
      db.exec(SQLITE_SCHEMA);
      const row = db.prepare("SELECT value FROM settings WHERE key = 'company_name'").get();
      const cid = Number(db.prepare('INSERT INTO companies (name) VALUES (?)').run((row && row.value) || 'My Company').lastInsertRowid);
      db.prepare('INSERT INTO departments (id, company_id, name, description, fields, created_at) SELECT id, ?, name, description, fields, created_at FROM departments_v1').run(cid);
      db.prepare(`INSERT INTO users (id, name, email, password_hash, role, company_id, department_id, active, created_at)
        SELECT u.id, u.name, u.email, u.password_hash,
          CASE WHEN u.role = 'admin' THEN 'super_admin' WHEN u.role = 'lead' THEN 'team_lead'
               WHEN d.can_view_all = 1 THEN 'hr' ELSE 'employee' END,
          CASE WHEN u.role = 'admin' THEN NULL ELSE ? END,
          CASE WHEN u.role = 'admin' THEN NULL ELSE u.department_id END,
          u.active, u.created_at
        FROM users_v1 u LEFT JOIN departments_v1 d ON d.id = u.department_id`).run(cid);
      db.exec('DROP TABLE users_v1; DROP TABLE departments_v1; COMMIT;');
    } catch (e) { db.exec('ROLLBACK;'); throw e; }
    db.exec('PRAGMA legacy_alter_table = OFF;');
  }
  const usersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get() || {}).sql || '';
  if (usersSql && !usersSql.includes("'management'")) {
    console.log('Upgrading database: adding the C-D & Management role...');
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN;');
    try {
      db.exec('ALTER TABLE users RENAME TO users_old;');
      db.exec(SQLITE_SCHEMA);
      db.exec(`INSERT INTO users (id, name, email, password_hash, role, company_id, department_id, active, created_at)
        SELECT id, name, email, password_hash, role, company_id, department_id, active, created_at FROM users_old;
        DROP TABLE users_old; COMMIT;`);
    } catch (e) { db.exec('ROLLBACK;'); throw e; }
    db.exec('PRAGMA legacy_alter_table = OFF;');
  }
}

// one shared connection per process (a warm Netlify function reuses it)
let opening = null;
function openDb() {
  if (!opening) opening = (DB_URL ? openPostgres(DB_URL) : Promise.resolve(openSqlite())).catch((e) => { opening = null; throw e; });
  return opening;
}

module.exports = { openDb, nowUtc, isUniqueError, PG_SCHEMA, openPostgres };
