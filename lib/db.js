// Postgres (Neon) for the Revenue Hub data, used when HUB_MODE=pg.
// DATABASE_URL is set by the Vercel ↔ Neon integration (Production and each Preview branch get their own database).
// Tests use PGlite (Postgres in process) with DB_DRIVER=pglite.
//
// Every tab of the old sheet is one set of rows in hub_rows, numbered like sheet rows (2, 3, …) so the app's
// row numbers (_row) and the backup copy in the sheet stay aligned. Small lookup ranges (Lists, Products, …) and
// the Settings tab live in hub_ranges.

let pool = null;
let ready = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hub_rows (
  tab text NOT NULL,
  row integer NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tab, row)
);
CREATE TABLE IF NOT EXISTS hub_ranges (
  range text PRIMARY KEY,
  vals jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hub_dirty (
  tab text PRIMARY KEY,
  since timestamptz NOT NULL DEFAULT now(),
  reason text
);
ALTER TABLE hub_dirty ADD COLUMN IF NOT EXISTS touched timestamptz;`;

function driver() {
  if (pool) return pool;
  if (process.env.DB_DRIVER === 'pglite') {
    // Built at run time so Vercel's file tracing does not ship the test-only database with every function.
    const { PGlite } = require(['@electric-sql', 'pglite'].join('/'));
    const db = new PGlite(process.env.PGLITE_DIR || undefined);
    // Same shape as pg's pool: query(text, params) → { rows }, and connect() → client for a transaction.
    // PGlite runs one statement at a time, so a "client" is the database itself, serialised by a queue.
    let chain = Promise.resolve();
    const client = { query: (t, p) => db.query(t, p), release() {} };
    pool = {
      // Plain queries also wait their turn, so none runs inside another caller's open transaction.
      query: async (t, p) => { const c = await pool.connect(); try { return await db.query(t, p); } finally { c.release(); } },
      exec: (t) => db.exec(t),
      close: () => db.close(),
      connect: () => new Promise((resolve) => { chain = chain.then(() => new Promise((done) => resolve({ ...client, release: done }))); }),
    };
    return pool;
  }
  if (!process.env.DATABASE_URL) {
    throw Object.assign(new Error('Server ยังไม่ได้ตั้งค่าฐานข้อมูล (DATABASE_URL)'), { status: 500 });
  }
  const { Pool } = require('pg');
  // Serverless: few connections per instance; Neon's pooled URL handles the rest.
  // TLS and certificate checks come from the URL (Neon gives sslmode=require). Pinned to verify-full: today pg
  // treats require as verify-full, but pg 9 will drop the certificate check for require.
  pool = new Pool({ connectionString: strictSsl(process.env.DATABASE_URL), max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
  pool.exec = (t) => pool.query(t);
  return pool;
}

async function init() {
  if (!ready) ready = driver().exec(SCHEMA).catch((e) => { ready = null; throw e; });
  return ready;
}

async function query(text, params) {
  await init();
  return driver().query(text, params);
}

// Runs fn(client) in one transaction.
async function tx(fn) {
  await init();
  const c = await driver().connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (x) { /* already gone */ }
    throw e;
  } finally { c.release(); }
}

// For tests: drop the in-process database.
function _reset() { pool = null; ready = null; }
async function close() { if (pool) { await (pool.close ? pool.close() : pool.end()); } _reset(); }

// sslmode require / prefer / verify-ca → verify-full (encrypted and the server certificate checked).
function strictSsl(url) { return String(url || '').replace(/([?&]sslmode=)(require|prefer|verify-ca)\b/i, '$1verify-full'); }

module.exports = { query, tx, init, close, _reset, _strictSsl: strictSsl };
