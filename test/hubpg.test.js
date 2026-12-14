// Revenue Hub on Postgres (HUB_MODE=pg) behaves like the sheet version: same rows, same row numbers,
// same computed columns. Runs on PGlite (Postgres in process), no network.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

function fresh(mode) {
  for (const k of Object.keys(require.cache)) if (/lib[\\/]core[\\/](hub|hubpg|db)\.js$/.test(k)) delete require.cache[k];
  process.env.HUB_MODE = mode;
  process.env.DB_DRIVER = 'pglite';
  process.env.HUB_SHADOW = 'off';
  delete process.env.PGLITE_DIR;
  const f = path.join(os.tmpdir(), `hubpg-mock-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, '{}');
  process.env.HUB_MOCK_FILE = f;
  return require('../lib/core/hub');
}

// The same script of writes on the mock store and on Postgres must read back the same.
async function script(hub) {
  await hub.appendRows('Requests', [
    { requestId: 'REQ-1', createdAt: '01/12/2026 10:00', requestedBy: 'a@globish.co.th', segment: 'B2B', company: 'บริษัท ก', taxId: '0105551135721', branch: '00000', status: 'new', totalPreVat: 1000 },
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
  const db = require('../lib/core/db');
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
