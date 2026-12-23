// Revenue Hub on Postgres (HUB_MODE=pg). Same calls and same row objects as the sheet version in hub.js:
// { _row, col: 'text', … }, rows numbered from 2 like the sheet, first column blank = no row.
//
// The sheet stays as a hidden backup copy. After each write, the rows it touched are copied to the sheet in the
// background, one tab at a time, as they stand in the database at that moment (never a stale patch). A copy that
// fails marks the tab in hub_dirty; resyncTab() rewrites the whole tab from the database (admin button, daily cron).
// A tab that is full gets more rows by itself (lib/sheetgrid.js).

const db = require('./db');
const { keepRoom, pastGrid } = require('./sheetgrid');

// Lookup ranges the app reads but accounting keeps in the sheet (pulled in by pullConfig), and Settings.
const RANGES = ['Products!A2:P', 'Components!B2:D', 'Lists!K2:L', 'Lists!H2:I', 'Settings!A2:B60'];
const SETTINGS = 'Settings!A2:B60';
// Tabs accounting edits in the sheet; the database copy is replaced from the sheet on each pull.
const CONFIG_TABS = ['DescTemplates'];

function str(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, 2000);
}
const fail = (m, status = 409) => Object.assign(new Error(m), { status });

module.exports = function makePg(h) {
  // h: { TABLES, DB_ONLY, col, cell, pgMode, sheet: { readTable, api, checkLayout, layoutReport } }
  const { TABLES } = h;
  const dbOnly = h.DB_ONLY || new Set(); // never written to, or read from, the sheet
  const shadowOn = () => process.env.HUB_SHADOW !== 'off' && !!process.env.HUB_SHEET_ID && !!process.env.GOOGLE_PRIVATE_KEY;
  const inputCols = (t) => TABLES[t].filter((c) => !c.startsWith('_'));

  // ---------------------------------------------------------------- background copy to the sheet
  const pending = new Set();
  const queues = new Map(); // tab → tail of its job chain: copies of one tab never overtake each other
  function later(p) {
    const q = p.catch(() => {}).finally(() => pending.delete(q));
    pending.add(q);
    try { require('@vercel/functions').waitUntil(q); } catch (e) { /* not on Vercel: flush() awaits it */ }
  }
  async function markDirty(tab, reason) {
    await db.query(`INSERT INTO hub_dirty (tab, reason, touched) VALUES ($1, $2, now()) ON CONFLICT (tab) DO UPDATE SET reason = EXCLUDED.reason, touched = now()`, [tab, String(reason || '').slice(0, 300)]).catch(() => {});
  }
  function enqueue(tab, job) {
    const prev = queues.get(tab) || Promise.resolve();
    const next = prev.then(job, job);
    queues.set(tab, next.catch(() => {}));
    later(next);
  }
  // Copy rows (by number) of a tab to the sheet, as they are in the database when the job runs.
  function shadowRows(tab, rows) {
    if (dbOnly.has(tab) || !shadowOn() || !rows.length) return;
    enqueue(tab, async () => {
      // A tab already out of step is rewritten whole by resyncTab; note that it changed again meanwhile.
      const dirty = await db.query('SELECT 1 FROM hub_dirty WHERE tab = $1', [tab]).then((r) => r.rows.length > 0).catch(() => true);
      if (dirty) { await db.query('UPDATE hub_dirty SET touched = now() WHERE tab = $1', [tab]).catch(() => {}); return; }
      try {
        const problem = await h.sheet.checkLayout(tab);
        if (problem) throw new Error(problem);
        const r = await db.query('SELECT row, data FROM hub_rows WHERE tab = $1 AND row = ANY($2::int[]) ORDER BY row', [tab, rows]);
        const byRow = new Map(r.rows.map((x) => [x.row, x.data || {}]));
        const data = [...new Set(rows)].sort((a, b) => a - b).map((row) => ({ range: `${tab}!A${row}:${h.col(TABLES[tab].length)}${row}`, values: [rowValues(tab, byRow.get(row) || {})] }));
        const last = Math.max(...rows);
        for (let i = 0; i < data.length; i += 500) {
          await keepRoom(h.sheet.api, tab, last, () => h.sheet.api('/values:batchUpdate', { method: 'POST', body: { valueInputOption: 'USER_ENTERED', data: data.slice(i, i + 500) } }));
        }
      } catch (e) { await markDirty(tab, e.message); }
    });
  }
  function shadowWhole(tab) {
    if (dbOnly.has(tab) || !shadowOn()) return;
    enqueue(tab, () => resyncTab(tab).catch((e) => markDirty(tab, e.message)));
  }
  // One sheet row: input columns from the database, null (= leave alone) on formula columns.
  function rowValues(tab, d) { return TABLES[tab].map((c) => (c.startsWith('_') ? null : h.cell(d[c] ?? '', c))); }
  async function flush() { while (pending.size) await Promise.all([...pending]); }

  // ---------------------------------------------------------------- rows
  const lock = (c, tab) => c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`hub:${tab}`]);
  const known = (t) => { if (!TABLES[t]) throw fail(`Unknown table ${t}`, 400); };

  // where: { field: value } = only the rows with that value (a hint for long tables: the sheet gives every row back).
  async function readTable(table, { where = null } = {}) {
    known(table);
    const cols = TABLES[table];
    const only = Object.entries(where || {});
    const r = await db.query(`SELECT row, data FROM hub_rows WHERE tab = $1${only.map((_, i) => ` AND data->>$${2 * i + 2}::text = $${2 * i + 3}`).join('')} ORDER BY row`, [table, ...only.flat()]);
    let rows = r.rows.map((x) => {
      const d = x.data || {};
      const o = { _row: x.row };
      for (const c of cols) o[c] = d[c] === undefined || d[c] === null ? '' : String(d[c]);
      return o;
    }).filter((o) => o[cols[0]] !== '');
    if (table === 'Requests') rows = await withInvoiced(rows);
    return rows;
  }

  // Requests Z/AA exactly as the sheet formulas (checked 14/12/2026):
  //   Z  = SUMIF(InvoiceRequests E = request, N) − SUMIF(E & "|" & W = request & "|rejected", N)
  //   AA = S − Z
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
    for (const c of inputCols(table)) if (o[c] !== undefined) out[c] = str(o[c]);
    return out;
  }
  async function insertRows(c, table, pairs) {
    for (let i = 0; i < pairs.length; i += 200) {
      const part = pairs.slice(i, i + 200);
      const vals = [], params = [table];
      part.forEach(([row, d]) => { params.push(row, JSON.stringify(d)); vals.push(`($1, $${params.length - 1}, $${params.length}::jsonb)`); });
      await c.query(`INSERT INTO hub_rows (tab, row, data) VALUES ${vals.join(',')}`, params);
    }
  }

  async function appendRows(table, objects) {
    known(table);
    if (!objects.length) return;
    const rows = objects.map((o) => clean(table, o));
    const first = await db.tx(async (c) => {
      await lock(c, table);
      const m = await c.query('SELECT COALESCE(MAX(row), 1) AS m FROM hub_rows WHERE tab = $1', [table]);
      const start = Number(m.rows[0].m) + 1;
      await insertRows(c, table, rows.map((d, i) => [start + i, d]));
      return start;
    });
    shadowRows(table, rows.map((_, i) => first + i));
    return first;
  }

  async function updateRow(table, rowNumber, fields) {
    known(table);
    const patch = clean(table, fields);
    if (!Object.keys(patch).length) return;
    const r = await db.query(`UPDATE hub_rows SET data = data || $3::jsonb, updated_at = now() WHERE tab = $1 AND row = $2`, [table, rowNumber, JSON.stringify(patch)]);
    const n = r.rowCount ?? r.affectedRows ?? 0;
    if (!n) {
      // The row is gone (the tab was rebuilt since it was read). Writing it would make a stray row; say so instead.
      console.error('hub updateRow: no row', table, rowNumber);
      await appendRows('SyncLog', [{ at: h.sheetDateTime(), source: 'hub', event: 'row_missing', reference: `${table}!${rowNumber}`, detail: Object.keys(patch).join(',') }]).catch(() => {});
      return;
    }
    shadowRows(table, [rowNumber]);
  }

  async function replaceTable(table, objects) {
    known(table);
    const rows = objects.map((o) => clean(table, o));
    await db.tx(async (c) => {
      await lock(c, table);
      await c.query('DELETE FROM hub_rows WHERE tab = $1', [table]);
      await insertRows(c, table, rows.map((d, i) => [i + 2, d]));
    });
    shadowWhole(table);
  }

  // ---------------------------------------------------------------- ranges (lookups, Settings)
  async function readRange(range) {
    const r = await db.query('SELECT vals FROM hub_ranges WHERE range = $1', [range]);
    return r.rows.length ? (r.rows[0].vals || []) : [];
  }
  const putRange = (c, range, vals) => c.query(`INSERT INTO hub_ranges (range, vals, updated_at) VALUES ($1, $2::jsonb, now()) ON CONFLICT (range) DO UPDATE SET vals = EXCLUDED.vals, updated_at = now()`, [range, JSON.stringify(vals)]);
  async function getSetting(key) {
    const rows = await readRange(SETTINGS);
    return String((rows.find((r) => String(r[0] || '').trim() === key) || [])[1] ?? '').trim();
  }
  async function setSetting(key, value) {
    const i = await db.tx(async (c) => {
      await lock(c, 'Settings');
      const r = await c.query('SELECT vals FROM hub_ranges WHERE range = $1', [SETTINGS]);
      const rows = r.rows.length ? r.rows[0].vals || [] : [];
      const k = rows.findIndex((x) => String(x[0] || '').trim() === key);
      if (k < 0) throw new Error(`Settings tab has no row "${key}"`);
      rows[k] = [rows[k][0], String(value)];
      await putRange(c, SETTINGS, rows);
      return k;
    });
    if (shadowOn()) enqueue('Settings', () => h.sheet.api(`/values/${encodeURIComponent(`Settings!B${i + 2}`)}?valueInputOption=RAW`, { method: 'PUT', body: { values: [[String(value)]] } }).catch((e) => markDirty('Settings', e.message)));
  }

  // ---------------------------------------------------------------- moving data between the sheet and the database
  // Accounting's lookup tabs: sheet → database. A range that suddenly holds far fewer rows (someone cleared the
  // tab by mistake) is not taken unless force is sent.
  async function pullConfig({ force = false } = {}) {
    const ranges = RANGES.filter((r) => r !== SETTINGS);
    const q = ranges.map((x) => 'ranges=' + encodeURIComponent(x)).join('&');
    const res = await h.sheet.api(`/values:batchGet?valueRenderOption=FORMATTED_VALUE&${q}`);
    const out = {};
    for (let i = 0; i < ranges.length; i++) {
      const vals = ((((res.valueRanges || [])[i] || {}).values) || []).filter((r) => r.some((v) => String(v ?? '').trim() !== ''));
      const old = (await readRange(ranges[i])).length;
      if (!force && old >= 5 && vals.length < old / 2) { out[ranges[i]] = `ไม่ได้ดึง: ในชีตเหลือ ${vals.length} แถว จากเดิม ${old}`; continue; }
      await db.tx((c) => putRange(c, ranges[i], vals));
      out[ranges[i]] = vals.length;
    }
    for (const t of CONFIG_TABS) {
      const rows = await h.sheet.readTable(t, { alone: true });
      const old = (await db.query('SELECT COUNT(*)::int AS n FROM hub_rows WHERE tab = $1', [t])).rows[0].n;
      if (!force && old >= 5 && rows.length < old / 2) { out[t] = `ไม่ได้ดึง: ในชีตเหลือ ${rows.length} แถว จากเดิม ${old}`; continue; }
      await db.tx(async (c) => {
        await lock(c, t);
        await c.query('DELETE FROM hub_rows WHERE tab = $1', [t]);
        await insertRows(c, t, rows.map((o) => [o._row, clean(t, o)]));
      });
      out[t] = rows.length;
    }
    return out;
  }

  // One-time move: every tab and range from the sheet into the database, keeping row numbers.
  // Never once the app runs on the database (the sheet is then only a copy that may be behind), never over data
  // without force, and never while a tab's columns are out of place.
  async function importAll({ force = false } = {}) {
    if (h.pgMode()) throw fail('แอปใช้ฐานข้อมูลอยู่แล้ว นำเข้าจากชีตซ้ำไม่ได้ (ชีตเป็นแค่สำเนา)');
    const has = await db.query('SELECT COUNT(*)::int AS n FROM hub_rows');
    if (has.rows[0].n > 0 && !force) throw fail(`ฐานข้อมูลมีข้อมูลอยู่แล้ว ${has.rows[0].n} แถว (ส่ง force เพื่อเขียนทับ)`);
    const layout = await h.sheet.layoutReport();
    const broken = Object.entries(layout).filter(([, p]) => p);
    if (broken.length) throw fail('หัวคอลัมน์ในชีตไม่ตรง นำเข้าไม่ได้: ' + broken.map(([t, p]) => `${t}: ${p}`).join(' · '));
    const out = {};
    for (const t of Object.keys(TABLES)) {
      if (dbOnly.has(t)) { out[t] = 'เก็บในฐานข้อมูลเท่านั้น'; continue; }
      let values;
      try {
        values = ((await h.sheet.api(`/values/${encodeURIComponent(`${t}!A2:${h.col(TABLES[t].length)}`)}?valueRenderOption=FORMATTED_VALUE`)) || {}).values || [];
      } catch (e) {
        if (/Unable to parse range/i.test(String(e.message))) { out[t] = 'ไม่มีแท็บนี้'; continue; }
        throw e;
      }
      const cols = TABLES[t];
      const pairs = [];
      values.forEach((r, i) => {
        const d = {};
        // Only input columns decide whether a row exists: formula columns can show values on empty rows.
        cols.forEach((c, j) => { if (!c.startsWith('_') && r[j] !== undefined && r[j] !== null && String(r[j]) !== '') d[c] = String(r[j]); });
        if (Object.keys(d).length) pairs.push([i + 2, d]);
      });
      await db.tx(async (c) => {
        await lock(c, t);
        await c.query('DELETE FROM hub_rows WHERE tab = $1', [t]);
        await insertRows(c, t, pairs);
      });
      out[t] = pairs.length;
    }
    const q = RANGES.map((x) => 'ranges=' + encodeURIComponent(x)).join('&');
    const res = await h.sheet.api(`/values:batchGet?valueRenderOption=FORMATTED_VALUE&${q}`);
    for (let i = 0; i < RANGES.length; i++) { const v = (((res.valueRanges || [])[i] || {}).values) || []; await db.tx((c) => putRange(c, RANGES[i], v)); out[RANGES[i]] = v.length; }
    await db.query('DELETE FROM hub_dirty');
    return out;
  }

  // Database → sheet, one whole tab: input columns only (formula columns are ARRAYFORMULAs the sheet fills itself).
  // Only when the app runs on the database with a sheet copy, and never from an empty database or onto a sheet
  // whose columns are out of place.
  async function resyncTab(table) {
    if (!h.pgMode() || !shadowOn()) throw fail('ซ่อมสำเนาในชีตได้เฉพาะตอนแอปใช้ฐานข้อมูลและเปิดสำเนาชีตไว้');
    const started = new Date();
    if (table === 'Settings') {
      const vals = await readRange(SETTINGS);
      if (!vals.length) throw fail('ฐานข้อมูลยังไม่มี Settings');
      await h.sheet.api(`/values/${encodeURIComponent(`Settings!A2:B${vals.length + 1}`)}?valueInputOption=RAW`, { method: 'PUT', body: { values: vals.map((r) => [String(r[0] ?? ''), String(r[1] ?? '')]) } });
      await db.query('DELETE FROM hub_dirty WHERE tab = $1 AND (touched IS NULL OR touched <= $2)', [table, started]);
      return vals.length;
    }
    known(table);
    if (dbOnly.has(table)) throw fail(`ตาราง ${table} เก็บในฐานข้อมูลเท่านั้น ไม่มีสำเนาในชีต`);
    const cols = TABLES[table];
    const r = await db.query('SELECT row, data FROM hub_rows WHERE tab = $1 ORDER BY row', [table]);
    if (!r.rows.length) throw fail(`ฐานข้อมูลไม่มีแถวของแท็บ ${table} ไม่เขียนทับชีต`);
    const problem = await h.sheet.checkLayout(table, { fresh: true });
    if (problem) throw fail(`หัวคอลัมน์ในชีตไม่ตรง: ${problem}`);
    const last = r.rows[r.rows.length - 1].row;
    const byRow = new Map(r.rows.map((x) => [x.row, x.data || {}]));
    const values = [];
    for (let row = 2; row <= last; row++) values.push(rowValues(table, byRow.get(row) || {}));
    for (let i = 0; i < values.length; i += 2000) {
      const part = values.slice(i, i + 2000);
      await keepRoom(h.sheet.api, table, last, () => h.sheet.api(`/values/${encodeURIComponent(`${table}!A${i + 2}:${h.col(cols.length)}${i + 1 + part.length}`)}?valueInputOption=USER_ENTERED`, { method: 'PUT', body: { values: part } }));
    }
    // Clear what is below, input columns only: each run of input columns between the formula columns.
    const runs = [];
    cols.forEach((c, j) => { if (c.startsWith('_')) return; const prev = runs[runs.length - 1]; if (prev && prev[1] === j - 1) prev[1] = j; else runs.push([j, j]); });
    for (const [a, z] of runs) {
      await h.sheet.api(`/values/${encodeURIComponent(`${table}!${h.col(a + 1)}${last + 1}:${h.col(z + 1)}`)}:clear`, { method: 'POST', body: {} })
        .catch((e) => { if (!pastGrid(e)) throw e; });
    }
    // Writes that came in while this ran (touched later) keep the tab marked for the next pass.
    await db.query('DELETE FROM hub_dirty WHERE tab = $1 AND (touched IS NULL OR touched <= $2)', [table, started]);
    return values.length;
  }
  async function dirtyTabs() { return (await db.query('SELECT tab, since, touched, reason FROM hub_dirty ORDER BY tab')).rows; }
  async function resyncDirty() {
    const out = {};
    for (const d of await dirtyTabs()) { try { out[d.tab] = await resyncTab(d.tab); } catch (e) { out[d.tab] = 'error: ' + e.message; } }
    return out;
  }

  return { readTable, appendRows, updateRow, replaceTable, readRange, getSetting, setSetting, pullConfig, importAll, resyncTab, resyncDirty, dirtyTabs, flush, shadowOn, RANGES, CONFIG_TABS };
};
