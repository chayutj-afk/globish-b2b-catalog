// Revenue Hub on Postgres (HUB_MODE=pg) behaves like the sheet version: same rows, same row numbers,
// same computed columns. Runs on PGlite (Postgres in process), no network.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

function fresh(mode) {
  for (const k of Object.keys(require.cache)) if (/lib[\\/](hub|hubpg|db)\.js$/.test(k)) delete require.cache[k];
  process.env.HUB_MODE = mode;
  process.env.DB_DRIVER = 'pglite';
  process.env.HUB_SHADOW = 'off';
  delete process.env.PGLITE_DIR;
  const f = path.join(os.tmpdir(), `hubpg-mock-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, '{}');
  process.env.HUB_MOCK_FILE = f;
  return require('../lib/hub');
}

// The same script of writes on the mock store and on Postgres must read back the same.
async function script(hub) {
  await hub.appendRows('Requests', [
    { requestId: 'REQ-1', createdAt: '01/12/2026 10:00', requestedBy: 'a@globish.co.th', segment: 'B2B', company: 'บริษัท ก', taxId: '0105555555554', branch: '00000', status: 'new', totalPreVat: 1000 },
    { requestId: 'REQ-2', createdAt: '01/12/2026 10:05', requestedBy: 'b@globish.co.th', segment: 'B2C', company: '=HYPERLINK("x")', status: 'new', totalPreVat: '2,500.00', classPicks: '{"G012":"G012-00001"}' },
  ]);
  await hub.appendRows('InvoiceRequests', [
    { ivRequestId: 'IVR-1', requestId: 'REQ-1', amountPreVat: 400, status: 'iv_issued', peakIvId: 'abc' },
    { ivRequestId: 'IVR-2', requestId: 'REQ-1', amountPreVat: 100, status: 'rejected' },
    { ivRequestId: 'IVR-3', requestId: 'REQ-1', amountPreVat: '250.50', status: 'new' },
  ]);
  const reqs = await hub.readTable('Requests');
  await hub.updateRow('Requests', reqs.find((r) => r.requestId === 'REQ-1')._row, { status: 'qt_approved', peakQtNo: 'QO-20261200001', _invoicedPreVat: 'ignored', notAColumn: 'x' });
  await hub.log('test', 'ev', 'REQ-1', 'detail');
  await hub.replaceTable('WHPackages', [{ id: '15', packageName: 'P1', status: '1' }, { id: '16', packageName: 'P2' }]);
  await hub.replaceTable('WHPackages', [{ id: '17', packageName: 'P3' }]);
}

const strip = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('_') || k === '_row')));

test('pg reads back what mock reads back (rows, row numbers, text columns)', async () => {
  const mock = fresh('mock');
  await script(mock);
  const want = {};
  for (const t of ['Requests', 'InvoiceRequests', 'WHPackages']) want[t] = strip(await mock.readTable(t));

  const pg = fresh('pg');
  await script(pg);
  for (const t of ['Requests', 'InvoiceRequests', 'WHPackages']) {
    const got = strip(await pg.readTable(t));
    // The mock keeps the sheet's ' prefix on text cells and readTable strips it; numbers come back as typed.
    assert.deepStrictEqual(got.map((r) => r._row), want[t].map((r) => r._row), t + ' row numbers');
    for (let i = 0; i < got.length; i++) {
      for (const k of Object.keys(want[t][i])) assert.strictEqual(String(got[i][k]), String(want[t][i][k]).replace(/^'/, ''), `${t} row ${i} ${k}`);
    }
  }
  const log = await pg.readTable('SyncLog');
  assert.strictEqual(log.length, 1);
  assert.strictEqual(log[0].event, 'ev');
});

test('Requests invoiced / remaining are computed like the sheet formulas (rejected INV requests do not count)', async () => {
  const pg = fresh('pg');
  await script(pg);
  const r1 = (await pg.readTable('Requests')).find((r) => r.requestId === 'REQ-1');
  assert.strictEqual(r1._invoicedPreVat, '650.50');
  assert.strictEqual(r1._remainingPreVat, '349.50');
  const r2 = (await pg.readTable('Requests')).find((r) => r.requestId === 'REQ-2');
  assert.strictEqual(r2._invoicedPreVat, '0.00');
  assert.strictEqual(r2._remainingPreVat, '2500.00');
});

test('appends at the same moment never share a row (the sheet could not promise this)', async () => {
  const pg = fresh('pg');
  await Promise.all(Array.from({ length: 25 }, (_, i) => pg.appendRows('SyncLog', [{ at: 'x', source: 's', event: 'e' + i }])));
  const rows = await pg.readTable('SyncLog');
  assert.strictEqual(rows.length, 25);
  assert.strictEqual(new Set(rows.map((r) => r._row)).size, 25);
  assert.deepStrictEqual(rows.map((r) => r._row), Array.from({ length: 25 }, (_, i) => i + 2));
});

test('a row whose first column is blank is not a row (same as the sheet)', async () => {
  const pg = fresh('pg');
  await pg.appendRows('Users', [{ email: 'a@globish.co.th', role: 'sales' }, { email: 'b@globish.co.th', role: 'op' }]);
  await pg.updateRow('Users', 2, { email: '' });
  const u = await pg.readTable('Users');
  assert.deepStrictEqual(u.map((x) => [x._row, x.email]), [[3, 'b@globish.co.th']]);
  await pg.appendRows('Users', [{ email: 'c@globish.co.th' }]);
  assert.deepStrictEqual((await pg.readTable('Users')).map((x) => x._row), [3, 4]);
});

test('settings and lookup ranges live in the database', async () => {
  const pg = fresh('pg');
  const impl = pg.pg();
  const db = require('../lib/db');
  await db.query(`INSERT INTO hub_ranges (range, vals) VALUES ('Settings!A2:B60', $1::jsonb), ('Lists!K2:L', $2::jsonb), ('Products!A2:P', $3::jsonb), ('Components!B2:D', $4::jsonb), ('Lists!H2:I', $5::jsonb)`,
    [JSON.stringify([['Spreadsheet role', 'Revenue Hub'], ['newContactSeq:CB', '1511']]), JSON.stringify([['B2B-S001', 'Siraprapa (Bee)'], ['', 'x']]),
      JSON.stringify([['KEY1', '', '', '', '', '', '', '', '', '', '', '', '', '', '', 'B2B-PVT']]), JSON.stringify([['Coach', '', 'SVC-1']]), JSON.stringify([['Private Class', 'Development']])]);
  assert.strictEqual(await pg.getSetting('newContactSeq:CB'), '1511');
  await pg.setSetting('newContactSeq:CB', 1512);
  assert.strictEqual(await pg.getSetting('newContactSeq:CB'), '1512');
  await assert.rejects(pg.setSetting('nope', 1), /no row/);
  assert.deepStrictEqual(await pg.readSalesPerf(), [{ code: 'B2B-S001', name: 'Siraprapa (Bee)' }]);
  const sc = await pg.readServiceCodes();
  assert.strictEqual(sc.byKeyHS.get('KEY1'), 'B2B-PVT');
  assert.strictEqual(sc.byComponent.get('Coach'), 'SVC-1');
  assert.deepStrictEqual(await pg.readList('Lists!H2:I'), [['Private Class', 'Development']]);
  assert.ok(impl.RANGES.includes('Settings!A2:B60'));
});

test('writeChecked catches a lost status write the same way', async () => {
  const pg = fresh('pg');
  await pg.appendRows('InvoiceRequests', [{ ivRequestId: 'IVR-9', status: 'new', updatedAt: 't0' }]);
  const row = (await pg.readTable('InvoiceRequests'))[0];
  await pg.writeChecked('InvoiceRequests', 'ivRequestId', row, { status: 'iv_draft' });
  assert.strictEqual((await pg.readTable('InvoiceRequests'))[0].status, 'iv_draft');
  assert.throws(() => pg.checkSeen(row, 'other|t9'), /มีคนอัปเดต/);
});

// ---------------------------------------------------------------- sheet copy, resync, import, pull (sheet API stubbed)
function stubbed({ pg = true, sheetValues = {}, layout = {}, ranges = {}, grid = null } = {}) {
  const hub = fresh(pg ? 'pg' : 'sheet');
  process.env.HUB_SHADOW = 'on'; process.env.HUB_SHEET_ID = 'SHEET'; process.env.GOOGLE_PRIVATE_KEY = 'k';
  const calls = [];
  const api = async (p, o = {}) => {
    calls.push({ p: decodeURIComponent(p), m: o.method || 'GET', body: o.body });
    // grid: { tab: rowCount }: a write below the last row is refused like the real API; appendDimension adds rows.
    if (grid) {
      if (p.startsWith('?fields=')) return { sheets: Object.keys(grid).map((t, i) => ({ properties: { sheetId: i * 7, title: t, gridProperties: { rowCount: grid[t] } } })) };
      if (p === ':batchUpdate') { const a = o.body.requests[0].appendDimension; if (grid.locked) throw new Error('You are trying to edit a protected cell or object.'); grid[Object.keys(grid)[a.sheetId / 7]] += a.length; return {}; }
      const ranges = o.body && o.body.data ? o.body.data.map((d) => d.range) : [(/^\/values\/([^?]+?)(:clear)?(\?|$)/.exec(decodeURIComponent(p)) || [])[1]].filter(Boolean);
      for (const r of o.method && o.method !== 'GET' ? ranges : []) { const [t, a1] = r.split('!'); const top = Math.max(...a1.match(/\d+/g).map(Number)); if (top > grid[t]) throw new Error(`Range (${r}) exceeds grid limits. Max rows: ${grid[t]}, max columns: 62`); }
    }
    if (/values:batchGet/.test(p)) { const rs = [...decodeURIComponent(p).matchAll(/ranges=([^&]+)/g)].map((x) => x[1]); return { valueRanges: rs.map((r) => ({ values: ranges[r] || [] })) }; }
    const m = /\/values\/([A-Za-z]+)!A2:/.exec(decodeURIComponent(p));
    if (m && (o.method || 'GET') === 'GET') return { values: sheetValues[m[1]] || [] };
    return {};
  };
  const impl = require('../lib/hubpg')({ TABLES: hub.TABLES, DB_ONLY: hub.DB_ONLY, col: (n) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }, cell: hub.cell, sheetDateTime: hub.sheetDateTime, pgMode: () => pg,
    sheet: { api, checkLayout: async (t) => layout[t] || '', layoutReport: async () => layout, readTable: async (t) => (sheetValues[t + ':rows'] || []) } });
  return { hub, impl, calls, done: () => { process.env.HUB_SHADOW = 'off'; delete process.env.HUB_SHEET_ID; delete process.env.GOOGLE_PRIVATE_KEY; } };
}

test('sheet copy: rows as they are in the database, formula columns left alone, one tab in order', async () => {
  const { impl, calls, done } = stubbed();
  await impl.appendRows('Requests', [{ requestId: 'R1', status: 'new', taxId: '0105555555554' }, { requestId: 'R2', status: 'new' }]);
  await impl.updateRow('Requests', 2, { status: 'qt_draft', peakQtNo: 'QO-1' });
  await impl.flush();
  const writes = calls.filter((c) => /batchUpdate/.test(c.p));
  assert.strictEqual(writes.length, 2, 'append = one batch, update = one batch');
  const last = writes[1].body.data[0];
  assert.strictEqual(last.range, 'Requests!A2:AN2');
  const cols = require('../lib/hub').TABLES.Requests;
  const v = last.values[0];
  assert.strictEqual(v[cols.indexOf('status')], 'qt_draft');
  assert.strictEqual(v[cols.indexOf('peakQtNo')], "'QO-1");
  assert.strictEqual(v[cols.indexOf('_invoicedPreVat')], null);
  assert.strictEqual(v[cols.indexOf('_remainingPreVat')], null);
  // The append's copy (sent first) also carries the database state at its own run, never older than the update.
  assert.strictEqual(writes[0].body.data.length, 2);
  done();
});

test('sheet copy: a failure marks the tab; later writes wait for the whole-tab repair', async () => {
  const { impl, calls, done } = stubbed({ layout: { Users: 'แท็บ Users คอลัมน์ A' } });
  await impl.appendRows('Users', [{ email: 'a@globish.co.th' }]);
  await impl.flush();
  assert.strictEqual((await impl.dirtyTabs()).map((d) => d.tab).join(), 'Users');
  await impl.updateRow('Users', 2, { role: 'op' });
  await impl.flush();
  assert.strictEqual(calls.filter((c) => /batchUpdate/.test(c.p)).length, 0, 'nothing written onto a tab whose columns moved');
  await assert.rejects(impl.resyncTab('Users'), /หัวคอลัมน์/);
  done();
});

test('resync: whole tab from the database, formula columns null, clears only input columns below', async () => {
  const { impl, calls, done } = stubbed();
  process.env.HUB_SHADOW = 'off';
  await impl.appendRows('Invoices', [{ ivNo: 'IV-1', preVat: '100' }, { ivNo: 'IV-2', preVat: '200', bankFee: '5' }]);
  process.env.HUB_SHADOW = 'on';
  const n = await impl.resyncTab('Invoices');
  assert.strictEqual(n, 2);
  const put = calls.find((c) => c.m === 'PUT');
  assert.ok(put.p.startsWith('/values/Invoices!A2:BJ3'));
  const cols = require('../lib/hub').TABLES.Invoices;
  assert.strictEqual(put.body.values[1][cols.indexOf('_arState')], null);
  assert.strictEqual(put.body.values[1][cols.indexOf('bankFee')], '5');
  const clears = calls.filter((c) => /:clear/.test(c.p)).map((c) => c.p.replace(/^\/values\//, '').replace(/:clear$/, ''));
  assert.deepStrictEqual(clears, ['Invoices!A4:Z', 'Invoices!AO4:BJ']);
  done();
});

test('a full tab gets more rows by itself: the row is copied, the tab is not marked, and the next write needs no extra call', async () => {
  const grid = { Users: 5, SyncLog: 2 };
  const { impl, calls, done } = stubbed({ grid });
  await impl.appendRows('SyncLog', [{ at: 't1', event: 'a' }]); await impl.flush();
  assert.ok(!calls.some((c) => c.p === ':batchUpdate'), 'a write that fits adds nothing');
  await impl.appendRows('SyncLog', [{ at: 't2', event: 'b' }, { at: 't3', event: 'c' }]); await impl.flush();
  assert.deepStrictEqual(calls.filter((c) => c.p === ':batchUpdate').map((c) => c.body.requests), [[{ appendDimension: { sheetId: 7, dimension: 'ROWS', length: 1002 } }]], 'rows added at the end of that tab only');
  assert.strictEqual(grid.SyncLog, 1004); assert.strictEqual(grid.Users, 5);
  const last = calls[calls.length - 1];
  assert.deepStrictEqual(last.body.data.map((d) => d.range), ['SyncLog!A3:E3', 'SyncLog!A4:E4'], 'the refused write is sent again');
  assert.deepStrictEqual(await impl.dirtyTabs(), []);
  const n = calls.length;
  await impl.appendRows('SyncLog', [{ at: 't4', event: 'd' }]); await impl.flush();
  assert.strictEqual(calls.length, n + 1);
  done();
});

test('resync of a tab longer than the sheet adds the missing rows; a workbook that refuses new rows marks the tab with the reason', async () => {
  const grid = { Users: 100, SyncLog: 3 };
  const s = stubbed({ grid });
  process.env.HUB_SHADOW = 'off';
  await s.impl.appendRows('SyncLog', Array.from({ length: 10 }, (_, i) => ({ at: 't' + i, event: 'e' })));
  process.env.HUB_SHADOW = 'on';
  assert.strictEqual(await s.impl.resyncTab('SyncLog'), 10);
  assert.strictEqual(grid.SyncLog, 1011);
  assert.strictEqual(s.calls.filter((c) => c.m === 'PUT').length, 2, 'refused once, then written');
  s.done();
  const l = stubbed({ grid: { SyncLog: 1, locked: true } });
  await l.impl.appendRows('SyncLog', [{ at: 't1', event: 'a' }]); await l.impl.flush();
  const d = await l.impl.dirtyTabs();
  assert.strictEqual(d.length, 1); assert.match(d[0].reason, /protected/);
  assert.strictEqual((await l.impl.readTable('SyncLog')).length, 1, 'the row itself is safe in the database');
  l.done();
});

test('a refusal about something other than the row count adds nothing', async () => {
  const { keepRoom } = require('../lib/sheetgrid');
  const calls = [];
  const api = async (p) => { calls.push(p); return { sheets: [{ properties: { sheetId: 1, title: 'Users', gridProperties: { rowCount: 500 } } }] }; };
  let sent = 0;
  await assert.rejects(keepRoom(api, 'Users', 20, async () => { sent++; throw new Error('Range (Users!ZZ2) exceeds grid limits. Max rows: 500, max columns: 12'); }), /ZZ2/);
  assert.strictEqual(sent, 1); assert.strictEqual(calls.length, 1, 'looked once, changed nothing');
  await assert.rejects(keepRoom(api, 'Users', 20, async () => { throw new Error('Quota exceeded'); }), /Quota/);
  assert.strictEqual(calls.length, 1, 'other errors do not even look');
});

test('resync refuses: empty database tab, sheet copy off, or app still on the sheet', async () => {
  const a = stubbed();
  await assert.rejects(a.impl.resyncTab('Requests'), /ไม่มีแถว/);
  process.env.HUB_SHADOW = 'off';
  await assert.rejects(a.impl.resyncTab('Requests'), /เฉพาะตอน/);
  a.done();
  const b = stubbed({ pg: false });
  await assert.rejects(b.impl.resyncTab('Requests'), /เฉพาะตอน/);
  b.done();
});

test('import: input columns decide the row, row numbers kept, refuses over data, after cutover, or on a broken layout', async () => {
  const T = require('../lib/hub').TABLES.Invoices;
  const row = (o) => T.map((c) => o[c] ?? '');
  const sheetValues = { Invoices: [row({ ivNo: 'IV-1', preVat: '1,000.00', _arState: 'Outstanding' }), row({ _arState: 'Outstanding', _aging: 'Not due' }), row({ ivNo: '', note: 'blank first col' }), row({ ivNo: "IV-'3" })] };
  const ranges = { 'Settings!A2:B60': [['Spreadsheet role', 'Revenue Hub']], 'Products!A2:P': [['K']] };
  const { impl, done } = stubbed({ pg: false, sheetValues, ranges });
  const out = await impl.importAll();
  assert.strictEqual(out.Invoices, 3);
  const db = require('../lib/db');
  const rows = (await db.query(`SELECT row, data FROM hub_rows WHERE tab = 'Invoices' ORDER BY row`)).rows;
  assert.deepStrictEqual(rows.map((r) => r.row), [2, 4, 5]);
  assert.strictEqual(rows[0].data.preVat, '1,000.00');
  assert.ok(!('_arState' in rows[0].data));
  assert.strictEqual(rows[2].data.ivNo, "IV-'3", 'a real apostrophe stays');
  assert.deepStrictEqual(await impl.readRange('Settings!A2:B60'), [['Spreadsheet role', 'Revenue Hub']]);
  await assert.rejects(impl.importAll(), /มีข้อมูลอยู่แล้ว/);
  done();
  const c = stubbed({ pg: true });
  await assert.rejects(c.impl.importAll({ force: true }), /ใช้ฐานข้อมูลอยู่แล้ว/);
  c.done();
  const d = stubbed({ pg: false, layout: { Requests: 'คอลัมน์ B ผิด' } });
  await assert.rejects(d.impl.importAll(), /หัวคอลัมน์/);
  d.done();
});

test('pull: lookup ranges and DescTemplates from the sheet; a tab cleared by mistake is not taken', async () => {
  const ranges = { 'Products!A2:P': Array.from({ length: 10 }, (_, i) => ['K' + i]), 'Components!B2:D': [['Coach', '', 'SVC']], 'Lists!K2:L': [['B2B-S001', 'Bee']], 'Lists!H2:I': [] };
  const s = stubbed({ ranges, sheetValues: { 'DescTemplates:rows': [{ _row: 2, key: 'PVT', th: 'ไทย', en: 'en' }] } });
  const out = await s.impl.pullConfig();
  assert.strictEqual(out['Products!A2:P'], 10);
  assert.strictEqual(out.DescTemplates, 1);
  assert.strictEqual((await s.impl.readTable('DescTemplates'))[0].th, 'ไทย');
  ranges['Products!A2:P'] = [['K0']];
  const out2 = await s.impl.pullConfig();
  assert.match(String(out2['Products!A2:P']), /ไม่ได้ดึง/);
  assert.strictEqual((await s.impl.readRange('Products!A2:P')).length, 10);
  assert.strictEqual((await s.impl.pullConfig({ force: true }))['Products!A2:P'], 1);
  s.done();
});

test('PeakHistory stays in the database: no copy, no resync, no import, no sheet read or write', async () => {
  const { hub, impl, calls, done } = stubbed();
  assert.ok(hub.DB_ONLY.has('PeakHistory'));
  const row = { kind: 'INV', peakIvId: 'p1', ivNo: 'IV-1', taxId: '0105555555554', preVat: 100 };
  await impl.appendRows('PeakHistory', [row]);
  await impl.updateRow('PeakHistory', 2, { status: 'Voided' });
  await impl.replaceTable('PeakHistory', [row, { ...row, peakIvId: 'p2' }]);
  await impl.flush();
  assert.strictEqual((await impl.readTable('PeakHistory')).length, 2);
  await assert.rejects(impl.resyncTab('PeakHistory'), /ฐานข้อมูลเท่านั้น/);
  assert.deepStrictEqual(calls, [], 'the sheet API was never called');
  assert.deepStrictEqual(await impl.dirtyTabs(), [], 'and the tab is not queued for repair');
  // A normal tab in the same run is still copied (the stub does see writes).
  await impl.appendRows('Users', [{ email: 'a@globish.co.th' }]); await impl.flush();
  assert.ok(calls.some((c) => /batchUpdate/.test(c.p)) && !JSON.stringify(calls).includes('PeakHistory'));
  done();
  // Import from the sheet (before cutover) skips it and leaves its database rows alone.
  const s = stubbed({ pg: false });
  const db = require('../lib/db');
  await db.query(`INSERT INTO hub_rows (tab, row, data) VALUES ('PeakHistory', 2, '{"kind":"INV","peakIvId":"p1"}')`);
  await s.impl.importAll({ force: true });
  assert.ok(!s.calls.some((c) => /PeakHistory/.test(c.p)));
  assert.strictEqual((await db.query(`SELECT 1 FROM hub_rows WHERE tab = 'PeakHistory'`)).rows.length, 1);
  // On the plain sheet: reads are empty, writes are refused, the layout check does not ask for a tab.
  assert.deepStrictEqual(await s.hub.readTable('PeakHistory'), []);
  await assert.rejects(s.hub.appendRows('PeakHistory', [row]), /ฐานข้อมูลเท่านั้น/);
  await assert.rejects(s.hub.updateRow('PeakHistory', 2, row), /ฐานข้อมูลเท่านั้น/);
  await assert.rejects(s.hub.replaceTable('PeakHistory', [row]), /ฐานข้อมูลเท่านั้น/);
  assert.ok(!('PeakHistory' in require('../lib/headers')));
  s.done();
});

test('DealTypeLog stays in the database too; an Invoices row with no data at all (like row 298 on Production) is skipped by every read', async () => {
  const { hub, impl, calls, done } = stubbed();
  const db = require('../lib/db');
  assert.ok(hub.DB_ONLY.has('DealTypeLog') && !('DealTypeLog' in require('../lib/headers')));
  await impl.appendRows('DealTypeLog', [{ dealTypeChangedAt: '16/12/2026 09:30', ivNo: 'IV-1', previousDealType: 'Recurring/Expansion', dealType: 'New Logo', reason: 'cn:c1' }]);
  await impl.flush();
  assert.strictEqual((await impl.readTable('DealTypeLog'))[0].reason, 'cn:c1');
  await assert.rejects(impl.resyncTab('DealTypeLog'), /ฐานข้อมูลเท่านั้น/);
  assert.deepStrictEqual(calls, []); assert.deepStrictEqual(await impl.dirtyTabs(), []);
  const inv = (n, iso) => ({ ivNo: `IV-${n}`, peakIvId: `p${n}`, issueDate: iso, segment: 'B2B', docStatus: 'Active', preVat: 1000, taxId: '0105500000011' });
  await impl.appendRows('Invoices', [inv(1, '05/08/2026'), inv(2, '05/09/2026')]);
  const nulls = JSON.stringify(Object.fromEntries(hub.TABLES.Invoices.map((c) => [c, null])));
  await db.query(`INSERT INTO hub_rows (tab, row, data) VALUES ('Invoices', 298, '{}'), ('Invoices', 299, $1)`, [nulls]);
  const rows = await impl.readTable('Invoices');
  assert.deepStrictEqual(rows.map((r) => r.ivNo), ['IV-1', 'IV-2']);
  const m = require('../lib/dealtype').monthly({ invoices: rows, history: [], requests: [], log: [] }, '2026-09');
  assert.strictEqual(m.rows.length, 1);
  await impl.flush(); done();
});

test('updateRow on a row that no longer exists writes nothing and leaves a note', async () => {
  const pg = fresh('pg');
  await pg.appendRows('Users', [{ email: 'a@globish.co.th' }]);
  await pg.updateRow('Users', 99, { role: 'op' });
  assert.deepStrictEqual((await pg.readTable('Users')).map((u) => u._row), [2]);
  assert.strictEqual((await pg.readTable('SyncLog')).filter((l) => l.event === 'row_missing').length, 1);
});

test('pg: readTable where gives only the matching rows, with their own row numbers', async () => {
  const hub = fresh('pg');
  await script(hub);
  await hub.log('dealtype', 'refresh_timeout', "IV-1,o'k", 'x');
  const all = await hub.readTable('SyncLog'), some = await hub.readTable('SyncLog', { where: { source: 'dealtype' } });
  assert.ok(all.length > 1);
  assert.deepStrictEqual(some, all.filter((r) => r.source === 'dealtype'));
  assert.deepStrictEqual((await hub.readTable('SyncLog', { where: { source: 'dealtype', event: "x' OR 1=1 --" } })), []);
  assert.strictEqual((await hub.readTable('SyncLog', { where: { source: 'dealtype', reference: "IV-1,o'k" } })).length, 1);
});

// The lease of lib/peakhistory.js on a real database: the row numbers Postgres gives decide which of two pulls goes on.
test('pg: of PEAK history pulls sent at the same moment one goes on, the others are refused before PEAK is asked', async () => {
  const hub = fresh('pg'), peak = require('../lib/peak'), was = { ...peak }, asked = [];
  for (const k of Object.keys(require.cache)) if (/lib[\\/](peakhistory|dealtype)\.js$/.test(k)) delete require.cache[k];
  const ph = require('../lib/peakhistory');
  const docs = Array.from({ length: 8 }, (_, i) => ({ id: 'z' + i, code: 'IV-z' + i, issuedDate: '20260805', contactCode: 'C1', preTaxAmount: 100, netAmount: 107, status: 'Approve', documentLink: 'https://x/?id=' + i }));
  const slow = async (what, x) => { asked.push(what); await new Promise((r) => setTimeout(r, 15)); return x; };
  Object.assign(peak, {
    listInvoices: () => slow('list', { docs, truncated: false }), listCreditNotes: () => slow('list', { docs: [], truncated: false }), linkNo: (l) => String(l || '').split('id=')[1] || '',
    readInvoices: ({ code }) => slow('doc', docs.filter((d) => d.code === code)), getContactByCode: (code) => slow('contact', { code, taxNumber: '0105500000011' }),
  });
  try {
    const got = await Promise.allSettled(Array.from({ length: 4 }, () => ph.pull('2026-08-01', '2026-08-31')));
    assert.deepStrictEqual(got.map((x) => (x.reason ? x.reason.status || x.reason.message : 'ok')).sort(), [409, 409, 409, 'ok']);
    assert.strictEqual(asked.length, 2 + 8 + 1);
    assert.deepStrictEqual((await hub.readTable('PeakHistory')).map((h) => h.ivNo).sort(), docs.map((d) => d.code.toUpperCase()));
    assert.deepStrictEqual((await hub.readTable('SyncLog')).filter((l) => l.source === 'peakhistory').map((l) => l.event).sort(), ['history_pull', 'history_pull_refused', 'history_pull_refused', 'history_pull_refused']);
    assert.deepStrictEqual((await ph.coverage()).pulled, ['2026-08-01..2026-08-31']);
    const again = await ph.pull('2026-08-01', '2026-08-31');
    assert.deepStrictEqual([again.added, again.updated, asked.length], [0, 0, 11 + 2]);
  } finally { Object.assign(peak, was); for (const k of Object.keys(require.cache)) if (/lib[\\/](peakhistory|dealtype)\.js$/.test(k)) delete require.cache[k]; }
});
