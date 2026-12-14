// Revenue Hub on Postgres (HUB_MODE=pg). Same calls and same row objects as the sheet version in hub.js:
// { _row, col: 'text', … }, rows numbered from 2 like the sheet, first column blank = no row.
//
// The sheet stays as a hidden backup copy: after each write the same change goes to the sheet in the background
// (shadow write). A shadow write that fails marks the tab in hub_dirty; resyncTab() rewrites the whole tab
// from the database (admin button and the daily cron).

const db = require('./db');

// Lookup ranges the app reads but accounting keeps in the sheet (pulled in by pullConfig), and Settings.
const RANGES = ['Products!A2:P', 'Components!B2:D', 'Lists!K2:L', 'Lists!H2:I', 'Settings!A2:B60'];
// Tabs accounting edits in the sheet; the database copy is replaced from the sheet on each pull.
const CONFIG_TABS = ['DescTemplates'];

function str(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, 2000);
}

module.exports = function makePg(h) {
  // h: { TABLES, sheet: { appendRows, updateRow, replaceTable, readTable, api, col, cell } }
  const { TABLES } = h;
  const shadowOn = () => process.env.HUB_SHADOW !== 'off' && !!process.env.HUB_SHEET_ID && !!process.env.GOOGLE_PRIVATE_KEY;

  // ---------------------------------------------------------------- background copy to the sheet
  const pending = new Set();
  function later(p) {
    const q = p.catch(() => {}).finally(() => pending.delete(q));
    pending.add(q);
    try { require('@vercel/functions').waitUntil(q); } catch (e) { /* not on Vercel: flush() awaits it */ }
  }
  async function markDirty(tab, reason) {
    await db.query(`INSERT INTO hub_dirty (tab, reason) VALUES ($1, $2) ON CONFLICT (tab) DO UPDATE SET reason = EXCLUDED.reason`, [tab, String(reason || '').slice(0, 300)]).catch(() => {});
  }
  function shadow(tab, fn) {
    if (!shadowOn()) return;
    later((async () => {
      const dirty = await db.query('SELECT 1 FROM hub_dirty WHERE tab = $1', [tab]).then((r) => r.rows.length > 0).catch(() => true);
      // A tab already out of step is rewritten whole by resyncTab; single-cell writes would land on wrong rows.
      if (dirty) return;
      try { await fn(); } catch (e) { await markDirty(tab, e.message); }
    })());
  }
  async function flush() { while (pending.size) await Promise.all([...pending]); }

  // ---------------------------------------------------------------- rows
  const lock = (c, tab) => c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`hub:${tab}`]);

  async function readTable(table) {
    const cols = TABLES[table];
    if (!cols) throw new Error(`Unknown table ${table}`);
    const r = await db.query('SELECT row, data FROM hub_rows WHERE tab = $1 ORDER BY row', [table]);
    let rows = r.rows.map((x) => {
      const d = x.data || {};
      const o = { _row: x.row };
      for (const c of cols) o[c] = d[c] === undefined || d[c] === null ? '' : String(d[c]);
      return o;
    }).filter((o) => o[cols[0]] !== '');
    if (table === 'Requests') rows = await withInvoiced(rows);
    return rows;
  }

  // Requests Z/AA (sheet formulas): invoiced = INV requests of the request that were not rejected; remaining = total − invoiced.
  async function withInvoiced(rows) {
    const r = await db.query(`SELECT data->>'requestId' AS id, data->>'amountPreVat' AS amt, data->>'status' AS st FROM hub_rows WHERE tab = 'InvoiceRequests'`);
    const sum = new Map();
    for (const x of r.rows) {
      if (!x.id || x.st === 'rejected') continue;
      sum.set(x.id, (sum.get(x.id) || 0) + num(x.amt));
    }
    return rows.map((o) => {
      const inv = Math.round((sum.get(o.requestId) || 0) * 100) / 100;
      return { ...o, _invoicedPreVat: inv.toFixed(2), _remainingPreVat: (Math.round((num(o.totalPreVat) - inv) * 100) / 100).toFixed(2) };
    });
  }
  function num(v) { const n = Number(String(v ?? '').replace(/[,\s฿]/g, '')); return Number.isFinite(n) ? n : 0; }

  function clean(table, o) {
    const out = {};
    for (const c of TABLES[table]) if (!c.startsWith('_') && o[c] !== undefined) out[c] = str(o[c]);
    return out;
  }

  async function appendRows(table, objects) {
    if (!TABLES[table]) throw new Error(`Unknown table ${table}`);
    if (!objects.length) return;
    const rows = objects.map((o) => clean(table, o));
    const first = await db.tx(async (c) => {
      await lock(c, table);
      const m = await c.query('SELECT COALESCE(MAX(row), 1) AS m FROM hub_rows WHERE tab = $1', [table]);
      const start = Number(m.rows[0].m) + 1;
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        const vals = [], params = [table];
        part.forEach((d, j) => { params.push(start + i + j, JSON.stringify(d)); vals.push(`($1, $${params.length - 1}, $${params.length}::jsonb)`); });
        await c.query(`INSERT INTO hub_rows (tab, row, data) VALUES ${vals.join(',')}`, params);
      }
      return start;
    });
    shadow(table, async () => { for (let i = 0; i < rows.length; i++) await h.sheet.updateRow(table, first + i, rows[i], { force: true }); });
    return first;
  }

  async function updateRow(table, rowNumber, fields) {
    if (!TABLES[table]) throw new Error(`Unknown table ${table}`);
    const patch = clean(table, fields);
    if (!Object.keys(patch).length) return;
    const r = await db.query(`UPDATE hub_rows SET data = data || $3::jsonb, updated_at = now() WHERE tab = $1 AND row = $2`, [table, rowNumber, JSON.stringify(patch)]);
    // A row the database does not have (should not happen): add it at that number so nothing is lost.
    if (!(r.rowCount || (r.affectedRows ?? 0))) {
      await db.query(`INSERT INTO hub_rows (tab, row, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (tab, row) DO UPDATE SET data = hub_rows.data || EXCLUDED.data`, [table, rowNumber, JSON.stringify(patch)]);
    }
    shadow(table, () => h.sheet.updateRow(table, rowNumber, patch, { force: true }));
  }

  async function replaceTable(table, objects) {
    if (!TABLES[table]) throw new Error(`Unknown table ${table}`);
    const rows = objects.map((o) => clean(table, o));
    await db.tx(async (c) => {
      await lock(c, table);
      await c.query('DELETE FROM hub_rows WHERE tab = $1', [table]);
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        const vals = [], params = [table];
        part.forEach((d, j) => { params.push(i + j + 2, JSON.stringify(d)); vals.push(`($1, $${params.length - 1}, $${params.length}::jsonb)`); });
        await c.query(`INSERT INTO hub_rows (tab, row, data) VALUES ${vals.join(',')}`, params);
      }
    });
    shadow(table, () => h.sheet.replaceTable(table, rows));
  }

  // ---------------------------------------------------------------- ranges (lookups, Settings)
  async function readRange(range) {
    const r = await db.query('SELECT vals FROM hub_ranges WHERE range = $1', [range]);
    return r.rows.length ? (r.rows[0].vals || []) : [];
  }
  async function writeRange(range, vals) {
    await db.query(`INSERT INTO hub_ranges (range, vals, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (range) DO UPDATE SET vals = EXCLUDED.vals, updated_at = now()`, [range, JSON.stringify(vals)]);
  }
  async function getSetting(key) {
    const rows = await readRange('Settings!A2:B60');
    return String((rows.find((r) => String(r[0] || '').trim() === key) || [])[1] ?? '').trim();
  }
  async function setSetting(key, value) {
    await db.tx(async (c) => {
      await lock(c, 'Settings');
      const r = await c.query('SELECT vals FROM hub_ranges WHERE range = $1', ['Settings!A2:B60']);
      const rows = r.rows.length ? r.rows[0].vals || [] : [];
      const i = rows.findIndex((x) => String(x[0] || '').trim() === key);
      if (i < 0) throw new Error(`Settings tab has no row "${key}"`);
      rows[i] = [rows[i][0], String(value)];
      await c.query(`INSERT INTO hub_ranges (range, vals, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (range) DO UPDATE SET vals = EXCLUDED.vals, updated_at = now()`, ['Settings!A2:B60', JSON.stringify(rows)]);
      if (shadowOn()) later(h.sheet.api(`/values/${encodeURIComponent(`Settings!B${i + 2}`)}?valueInputOption=RAW`, { method: 'PUT', body: { values: [[String(value)]] } }).catch((e) => markDirty('Settings', e.message)));
    });
  }

  // ---------------------------------------------------------------- moving data between the sheet and the database
  // Accounting's lookup tabs: sheet → database. Returns what was read.
  async function pullConfig() {
    const ranges = RANGES.filter((r) => !r.startsWith('Settings!'));
    const q = ranges.map((x) => 'ranges=' + encodeURIComponent(x)).join('&');
    const res = await h.sheet.api(`/values:batchGet?valueRenderOption=FORMATTED_VALUE&${q}`);
    const out = {};
    for (let i = 0; i < ranges.length; i++) {
      const vals = (((res.valueRanges || [])[i] || {}).values) || [];
      await writeRange(ranges[i], vals);
      out[ranges[i]] = vals.length;
    }
    for (const t of CONFIG_TABS) {
      const rows = await h.sheet.readTable(t, { alone: true });
      await db.tx(async (c) => {
        await lock(c, t);
        await c.query('DELETE FROM hub_rows WHERE tab = $1', [t]);
        for (const o of rows) await c.query('INSERT INTO hub_rows (tab, row, data) VALUES ($1, $2, $3::jsonb)', [t, o._row, JSON.stringify(clean(t, o))]);
      });
      out[t] = rows.length;
    }
    return out;
  }

  // One-time move: every tab and range from the sheet into the database, keeping row numbers.
  // Refuses to run over a database that already has data unless force is set.
  async function importAll({ force = false } = {}) {
    const has = await db.query('SELECT COUNT(*)::int AS n FROM hub_rows');
    if (has.rows[0].n > 0 && !force) throw new Error(`ฐานข้อมูลมีข้อมูลอยู่แล้ว ${has.rows[0].n} แถว (ส่ง force เพื่อเขียนทับ)`);
    const out = {};
    for (const t of Object.keys(TABLES)) {
      let values;
      try {
        values = ((await h.sheet.api(`/values/${encodeURIComponent(`${t}!A2:${h.col(TABLES[t].length)}`)}?valueRenderOption=FORMATTED_VALUE`)) || {}).values || [];
      } catch (e) {
        if (/Unable to parse range/i.test(String(e.message))) { out[t] = 'ไม่มีแท็บนี้'; continue; }
        throw e;
      }
      const cols = TABLES[t];
      const rows = [];
      values.forEach((r, i) => {
        if (!r.some((v) => String(v ?? '') !== '')) return;
        const d = {};
        cols.forEach((c, j) => { if (!c.startsWith('_') && r[j] !== undefined && r[j] !== '') d[c] = String(r[j]).replace(/^'/, ''); });
        rows.push([i + 2, d]);
      });
      await db.tx(async (c) => {
        await lock(c, t);
        await c.query('DELETE FROM hub_rows WHERE tab = $1', [t]);
        for (let i = 0; i < rows.length; i += 200) {
          const part = rows.slice(i, i + 200);
          const vals = [], params = [t];
          part.forEach(([row, d]) => { params.push(row, JSON.stringify(d)); vals.push(`($1, $${params.length - 1}, $${params.length}::jsonb)`); });
          await c.query(`INSERT INTO hub_rows (tab, row, data) VALUES ${vals.join(',')}`, params);
        }
      });
      out[t] = rows.length;
    }
    const q = RANGES.map((x) => 'ranges=' + encodeURIComponent(x)).join('&');
    const res = await h.sheet.api(`/values:batchGet?valueRenderOption=FORMATTED_VALUE&${q}`);
    for (let i = 0; i < RANGES.length; i++) { const v = (((res.valueRanges || [])[i] || {}).values) || []; await writeRange(RANGES[i], v); out[RANGES[i]] = v.length; }
    await db.query('DELETE FROM hub_dirty');
    return out;
  }

  // Database → sheet, one whole tab (input columns only; formula columns are left to the sheet).
  async function resyncTab(table) {
    const cols = TABLES[table];
    const r = await db.query('SELECT row, data FROM hub_rows WHERE tab = $1 ORDER BY row', [table]);
    const last = r.rows.length ? r.rows[r.rows.length - 1].row : 1;
    const byRow = new Map(r.rows.map((x) => [x.row, x.data || {}]));
    const values = [];
    for (let row = 2; row <= last; row++) {
      const d = byRow.get(row) || {};
      values.push(cols.map((c) => (c.startsWith('_') ? null : h.cell(d[c] ?? '', c))));
    }
    for (let i = 0; i < values.length; i += 2000) {
      const part = values.slice(i, i + 2000);
      await h.sheet.api(`/values/${encodeURIComponent(`${table}!A${i + 2}:${h.col(cols.length)}${i + 1 + part.length}`)}?valueInputOption=USER_ENTERED`, { method: 'PUT', body: { values: part } });
    }
    // Clear only the input columns below: the formula columns are ARRAYFORMULAs that fill themselves.
    const firstFormula = cols.findIndex((c) => c.startsWith('_'));
    const clearTo = firstFormula < 0 ? cols.length : firstFormula;
    await h.sheet.api(`/values/${encodeURIComponent(`${table}!A${last + 1}:${h.col(clearTo)}`)}:clear`, { method: 'POST', body: {} })
      .catch((e) => { if (!/exceeds grid limits/i.test(String(e && e.message))) throw e; });
    await db.query('DELETE FROM hub_dirty WHERE tab = $1', [table]);
    return values.length;
  }
  async function dirtyTabs() { return (await db.query('SELECT tab, since, reason FROM hub_dirty ORDER BY tab')).rows; }
  async function resyncDirty() {
    const out = {};
    for (const d of await dirtyTabs()) { try { out[d.tab] = await resyncTab(d.tab); } catch (e) { out[d.tab] = 'error: ' + e.message; } }
    return out;
  }

  return { readTable, appendRows, updateRow, replaceTable, readRange, getSetting, setSetting, pullConfig, importAll, resyncTab, resyncDirty, dirtyTabs, flush, RANGES, CONFIG_TABS };
};
