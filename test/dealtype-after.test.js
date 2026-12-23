// The deal type step (lib/dealtype.js after()) is the last thing a request does: save → SyncLog → chat → after().
// Slow, stuck, failing or with the database gone, it takes no message and no log with it, and the user still gets 200
// within its time limit. Every way in is in test/e2e/after-paths.cjs; the same over HTTP: test/e2e/dealtype-after.cjs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dealtype-after-')), DB = DIR + '/db.json', PEAK = DIR + '/peak.json', TRACE = DIR + '/trace.log';
const chatUrl = (room) => `https://chat.googleapis.com/v1/spaces/${room}/messages?key=k&token=t`;
Object.assign(process.env, { HUB_MODE: 'mock', HUB_MOCK_FILE: DB, FAKE_PEAK_FILE: PEAK, AUTH_SECRET: 'unit-secret-unit-secret-unit-secret-1234', OWNER_EMAILS: 'admin@globish.co.th', PEAK_MODE: 'prod', PEAK_CONNECT_ID: 'cid', PEAK_PASSWORD: 'pw', PEAK_USER_TOKEN: 'ut', PEAK_WEBHOOK_KEY: 'hookkey123', PEAK_HOOK_RECHECK_MS: '30,30', GCHAT_WEBHOOK_URL: chatUrl('MAIN'), GCHAT_FINANCE_WEBHOOK_URL: chatUrl('FIN') });
execFileSync(process.execPath, [path.join(__dirname, 'e2e/seed.cjs'), DB]);
fs.copyFileSync(path.join(__dirname, 'e2e/peak-seed.json'), PEAK);
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

require('./e2e/fakepeak.cjs');
const hub = require('../lib/hub'), dt = require('../lib/dealtype'), { sign } = require('../lib/session');
const HOST = 'localhost:3950';
async function call(who, method, url, body, headers = {}) {
  const u = new URL(url, 'http://' + HOST);
  const cookie = who ? 'gc_session=' + sign({ email: who, name: who.split('@')[0], exp: Date.now() + 3600e3 }) : '';
  const req = { method, url, query: Object.fromEntries(u.searchParams), headers: { host: HOST, origin: 'http://' + HOST, 'x-forwarded-proto': 'http', cookie, ...headers }, body };
  let code = 200, out;
  const res = { setHeader() {}, status(c) { code = c; return res; }, json(o) { out = o; return res; }, send(o) { out = o; return res; }, end(o) { out = o; return res; } };
  await require('..' + u.pathname)(req, res);
  return [code, out];
}
const db = () => { const x = JSON.parse(fs.readFileSync(DB, 'utf8')); return Object.fromEntries(Object.entries(hub.TABLES).map(([t, cols]) => [t, (x[t] || []).map((r) => Object.fromEntries(cols.map((c, i) => [c, String(r[i] ?? '').replace(/^'/, '')])))])); };
const seedDb = (tables) => { const x = JSON.parse(fs.readFileSync(DB, 'utf8')); for (const [t, rows] of Object.entries(tables)) x[t] = rows.map((r) => hub.TABLES[t].map((c) => r[c] ?? '')); fs.writeFileSync(DB, JSON.stringify(x)); };
const peak = () => JSON.parse(fs.readFileSync(PEAK, 'utf8'));
const setPeak = (f) => { const s = peak(); f(s); fs.writeFileSync(PEAK, JSON.stringify(s)); };
const A = require('./e2e/after-paths.cjs')({ call, db, peak, setPeak, seedDb });
const lines = () => fs.readFileSync(TRACE, 'utf8').split('\n').filter(Boolean);
const stepLogs = (event) => db().SyncLog.filter((l) => l.source === 'dealtype' && l.event === event);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request with a fault in the step. waiting: what was missing while the step was still on its way.
async function run(p, step) {
  await A.reset();
  if (p.prep) await p.prep();
  p.ready();
  setPeak((s) => { s.step = step; });
  fs.writeFileSync(TRACE, '');
  let answer = null, waiting = null;
  const t0 = Date.now(), going = p.go().then((a) => { answer = a; });
  while (!answer && Date.now() - t0 < 3000) { // the code before the limit never answers: fail, do not hang
    if (!waiting && lines().includes('after start')) waiting = A.missing(p);
    await Promise.race([going, sleep(5)]);
  }
  const ms = Date.now() - t0;
  setPeak((s) => { s.step = {}; });
  return { status: answer ? answer[0] : 'no answer', ms, waiting, lines: lines(), missing: A.missing(p) };
}
const quiet = (t) => { t.mock.method(console, 'error', () => {}); t.mock.method(console, 'warn', () => {}); };

for (const [name, p] of Object.entries(A.PATHS)) {
  test(`${name}: save → SyncLog → chat → after(), whatever happens to after()`, async (t) => {
    quiet(t);
    await t.test('slow: in order, everything there while it runs, types computed', async () => {
      const r = await run(p, { slow: 60 });
      assert.strictEqual(r.status, 200);
      assert.ok(A.inOrder(p, r.lines), r.lines.join(' > '));
      assert.deepStrictEqual([r.waiting, r.missing], [[], []]);
      assert.ok(A.typesOk(p), JSON.stringify(db().Invoices.map((x) => [x.ivNo, x.dealType])));
    });
    await t.test('stuck: 200 at the limit, SyncLog says so, the next run finishes it', async () => {
      const r = await run(p, { hang: true, cap: 120 });
      assert.strictEqual(r.status, 200);
      assert.ok(r.ms < 1500, `${r.ms} ms`);
      assert.deepStrictEqual([r.waiting, r.missing], [[], []]);
      assert.strictEqual(stepLogs('refresh_timeout').length, 1);
      assert.match(stepLogs('refresh_timeout')[0].detail, /dealtype ค้าง/);
      assert.ok(A.named(p, stepLogs('refresh_timeout')[0]), JSON.stringify(stepLogs('refresh_timeout')));
      assert.ok(!A.typesOk(p), 'nothing was computed by the stuck run');
      assert.strictEqual((await A.nextRun())[0], 200);
      assert.ok(A.typesOk(p), JSON.stringify(db().Invoices.map((x) => [x.ivNo, x.dealType])));
    });
    await t.test('failing: 200, SyncLog says so, the next run finishes it', async () => {
      const r = await run(p, { fail: true });
      assert.strictEqual(r.status, 200);
      assert.ok(A.inOrder(p, r.lines), r.lines.join(' > '));
      assert.deepStrictEqual(r.missing, []);
      assert.strictEqual(stepLogs('refresh_failed').length, 1);
      assert.ok(A.named(p, stepLogs('refresh_failed')[0]), JSON.stringify(stepLogs('refresh_failed')));
      await A.nextRun();
      assert.ok(A.typesOk(p), JSON.stringify(db().Invoices.map((x) => [x.ivNo, x.dealType])));
    });
    await t.test('the database gone from there on: still 200, nothing lost', async () => {
      const r = await run(p, { dbGone: true });
      assert.strictEqual(r.status, 200);
      assert.ok(A.inOrder(p, r.lines), r.lines.join(' > '));
      assert.deepStrictEqual(r.missing, []);
    });
  });
}

test('the time limits: the step and its SyncLog line together stay under 10 s', () => {
  assert.ok(dt.LIMIT.refresh + dt.LIMIT.log < 10000, JSON.stringify(dt.LIMIT));
});

test('a run given up on writes nothing once it gets its data after all', async (t) => {
  quiet(t);
  const p = A.PATHS['Webhook void INV'];
  const r = await run(p, { slow: 400, cap: 100 });
  assert.strictEqual(r.status, 200);
  assert.ok(r.ms < 390, `${r.ms} ms`);
  const before = JSON.stringify([db().Invoices, db().DealTypeLog]);
  await sleep(500);
  assert.strictEqual(JSON.stringify([db().Invoices, db().DealTypeLog]), before);
  await A.nextRun();
  assert.ok(A.typesOk(p));
  assert.strictEqual(db().DealTypeLog.filter((l) => l.ivNo === A.V.V2.ivNo && l.trigger !== 'recompute').length, 1, 'one change, one line');
});

test('SyncLog stuck as well: the user waits for its own short limit, not for ever', async (t) => {
  quiet(t);
  const log = hub.log, was = { ...dt.LIMIT };
  t.after(() => { hub.log = log; Object.assign(dt.LIMIT, was); setPeak((s) => { s.step = {}; }); });
  await A.reset();
  setPeak((s) => { s.step = { fail: true, cap: 100 }; });
  dt.LIMIT.log = 100;
  hub.log = () => new Promise(() => {});
  const t0 = Date.now();
  await dt.after('void');
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
});

test('one webhook with several INVs: each logged and announced, one run at the very end', async (t) => {
  quiet(t);
  const { V3, V5 } = A.V;
  await A.reset();
  A.add(A.pk(V3), A.pk(V5));
  setPeak((s) => { s.classes[V5.peakIvId] = { G012: 'G012-00002' }; });
  fs.writeFileSync(TRACE, '');
  const [s, j] = await call(null, 'POST', '/api/users?view=peak-hook&type=invoice', { PeakInvoices: { invoices: [A.doc(V3.peakIvId), A.doc(V5.peakIvId)] }, eventType: 'Approve' }, { 'x-api-key': 'hookkey123' });
  assert.deepStrictEqual([s, j.results], [200, ['issued', 'added to AR from PEAK']]);
  const l = lines();
  assert.deepStrictEqual(l.filter((x) => !x.startsWith('save ')), ['log invoice_Approve', 'chat', 'log invoice_Approve', 'chat', 'after start', 'after end'], l.join(' > '));
  assert.ok(db().Invoices.filter((r) => [V3.ivNo, V5.ivNo].includes(r.ivNo)).every((r) => r.dealType && r.dealTypeBasis));
});

test('addFromPeak: does the step itself unless told the caller will', async (t) => {
  const { addFromPeak } = require('../lib/peaksync'), { V5 } = A.V, V7 = { ...V5, ivNo: 'IV-20261200107', peakIvId: 'v7' };
  await A.reset();
  A.add(A.pk(V5), A.pk(V7));
  const calls = [], real = dt.after;
  t.after(() => { dt.after = real; });
  dt.after = async (...a) => { calls.push(a); };
  assert.strictEqual((await addFromPeak(A.pk(V5), { dealType: false })).dealTypeDue, 'peak_auto');
  assert.deepStrictEqual(calls, []);
  assert.strictEqual((await addFromPeak(A.pk(V7))).dealTypeDue, undefined);
  assert.deepStrictEqual(calls.map(([event, ids, invs]) => [event, ids, invs.map((r) => r.ivNo)]), [['peak_auto', ['v7'], [V7.ivNo]]]);
});

test('syncInvoice: the same, and it names the INV it changed', async (t) => {
  const { syncInvoice } = require('../lib/peaksync'), { V1 } = A.V, calls = [], real = dt.after;
  await A.reset();
  t.after(() => { dt.after = real; });
  dt.after = async (event, ids, invs) => { calls.push([event, ids, invs.map((r) => [r.ivNo, r.issueDate])]); };
  await syncInvoice(A.pk(V1, { issuedDate: '20261105' }));
  await syncInvoice(A.pk(V1, { issuedDate: '20261105', status: 'Voided', isVoid: 1 }));
  assert.deepStrictEqual(calls, [['edit', [], [[V1.ivNo, '05/11/2026']]], ['void', [], [[V1.ivNo, '05/11/2026']]]]);
});

test('one webhook with several INVs cut off: one line names them all, each with its deal; both get their first type next time', async (t) => {
  quiet(t);
  const { V3, V5 } = A.V;
  await A.reset();
  A.add(A.pk(V3), A.pk(V5));
  setPeak((s) => { s.classes[V5.peakIvId] = { G012: 'G012-00002' }; s.step = { hang: true, cap: 100 }; });
  const [s] = await call(null, 'POST', '/api/users?view=peak-hook&type=invoice', { PeakInvoices: { invoices: [A.doc(V3.peakIvId), A.doc(V5.peakIvId)] }, eventType: 'Approve' }, { 'x-api-key': 'hookkey123' });
  assert.strictEqual(s, 200);
  setPeak((x) => { x.step = {}; });
  const [l, ...more] = stepLogs('refresh_timeout');
  assert.deepStrictEqual([more.length, l.reference], [0, `${V3.ivNo},${V5.ivNo}`]);
  assert.ok(l.detail.endsWith(` · คำนวณครั้งแรก: ${V3.peakIvId},${V5.peakIvId} · INV ${V3.ivNo} ดีล ${V3.qtNo}, ${V5.ivNo} ดีล ${V5.peakIvId}`), l.detail);
  await A.nextRun();
  assert.ok(db().Invoices.filter((r) => [V3.ivNo, V5.ivNo].includes(r.ivNo)).every((r) => r.dealType && r.dealTypeBasis));
});

// The health page: what the step still owes. Its numbers come from what is stored, not from counting log lines.
const health = async () => { const [s, j] = await call('admin@globish.co.th', 'GET', '/api/users?view=health&fresh=1'); assert.strictEqual(s, 200); return j; };
const own = (h) => h.items.filter((i) => i.area === 'ประเภทดีล');
const ZERO = { refreshTimeout: 0, refreshFailed: 0, stale: 0, noComputed: 0, noComputedOlder: 0 };

test('health: 0 and no warning when every run finished; both numbers are always on the page', async (t) => {
  quiet(t);
  await A.reset();
  const h = await health();
  assert.deepStrictEqual(h.dealType, ZERO);
  assert.deepStrictEqual(own(h).map((i) => [i.level, i.title]), [['ok', 'refresh_timeout ที่ยังไม่ถูกคำนวณตามทัน (0)'], ['ok', 'INV ที่ยังไม่มีประเภทดีลจากระบบ (no-computed-dealtype) (0)']]);
});

for (const name of Object.keys(A.PATHS)) {
  test(`health · ${name}: a stuck run is counted until a later run has caught up`, async (t) => {
    quiet(t);
    const p = A.PATHS[name];
    await run(p, { hang: true, cap: 100 });
    const h = await health(), fresh = !!A.first(p);
    assert.strictEqual(h.dealType.refreshTimeout, 1, JSON.stringify(h.dealType));
    assert.ok(h.dealType.stale >= 1);
    assert.strictEqual(h.dealType.noComputed, fresh ? 1 : 0, 'an INV waiting for its first type is out of the KPI meanwhile');
    const [late, none] = ['refresh_timeout', 'no-computed'].map((k) => own(h).find((i) => i.title.includes(k)));
    assert.deepStrictEqual([late.level, none.level], ['warn', fresh ? 'warn' : 'ok']);
    if (fresh) assert.ok(none.detail.includes(`${p.inv.ivNo} (ดีล ${p.deal || p.inv.qtNo})`), none.detail);
    await A.nextRun();
    assert.deepStrictEqual((await health()).dealType, ZERO, 'caught up; the SyncLog line itself stays');
    assert.strictEqual(stepLogs('refresh_timeout').length, 1);
  });
}

test('health: a failed run, and a server that died before it could log anything', async (t) => {
  quiet(t);
  const p = A.PATHS['Webhook void INV'];
  await run(p, { fail: true });
  let h = await health();
  assert.deepStrictEqual([h.dealType.refreshTimeout, h.dealType.refreshFailed, h.dealType.stale], [0, 1, 1]);
  const lines = () => own(h).map((i) => `${i.level} ${i.title}${i.detail ? ': ' + i.detail : ''}`);
  // A line with a warning always has a count above 0: "refresh_timeout … (0)" stays quiet next to the other two.
  assert.deepStrictEqual(lines().slice(0, 2), ['warn refresh_failed ที่ยังไม่ถูกคำนวณตามทัน (1)', 'warn INV ที่ประเภทในระบบยังไม่ตรงผลคำนวณ (1): IV-20261000102 (ดีล QO-V1000102)']);
  assert.ok(lines().includes('ok refresh_timeout ที่ยังไม่ถูกคำนวณตามทัน (0)'), lines().join('\n'));
  seedDb({ SyncLog: [] }); // no line at all: the row out of step still shows
  h = await health();
  assert.deepStrictEqual([h.dealType.refreshTimeout, h.dealType.refreshFailed, h.dealType.stale], [0, 0, 1]);
  assert.deepStrictEqual(own(h).filter((i) => i.level === 'warn').map((i) => i.title), ['INV ที่ประเภทในระบบยังไม่ตรงผลคำนวณ (1)']);
});

test('health: a stuck run of one customer is not kept open by another customer; INVs before H2 are told apart', async (t) => {
  quiet(t);
  await A.reset();
  const one = db().Invoices, W = { ...one[0], ivNo: 'IV-20261200900', peakIvId: 'w1', issueDate: '10/12/2026', taxId: '0105500000888', clientCode: 'CW', qtNo: 'QO-W1', dealKey: '' };
  const old = { ...W, ivNo: 'IV-20260300900', peakIvId: 'w0', issueDate: '10/03/2026', taxId: '0105500000777', qtNo: 'QO-W0', dealType: '', dealTypeBasis: '' };
  const line = { at: '20/12/2026 10:00', source: 'dealtype', event: 'refresh_timeout', reference: A.V.V1.ivNo, detail: `dealtype ค้าง (void) · INV ${A.V.V1.ivNo} ดีล ${A.V.V1.qtNo}` };
  seedDb({ Invoices: [...one, W, old], SyncLog: [line] }); // W's own deal key is missing: stale, but not because of that line
  const d = (await health()).dealType;
  assert.deepStrictEqual(d, { ...ZERO, stale: 1, noComputedOlder: 1 });
});

test('health: a table that cannot be read gives no numbers, never a false 0', async (t) => {
  quiet(t);
  await A.reset();
  const read = hub.readTable;
  for (const table of ['PeakHistory', 'SyncLog', 'Invoices', 'Requests']) {
    hub.readTable = async (x, ...a) => { if (x === table) throw new Error('db down'); return read(x, ...a); };
    try { const h = await require('../lib/health').collect(); assert.strictEqual(h.dealType, null, table); assert.deepStrictEqual(own(h), []); assert.ok(h.items.some((i) => i.level === 'bad' && /db down/.test(i.detail))); }
    finally { hub.readTable = read; }
  }
});

test('health: on the plain sheet the step does not run, so nothing is counted', async (t) => {
  quiet(t);
  await A.reset();
  const stores = hub.stores;
  t.after(() => { hub.stores = stores; });
  hub.stores = (x) => x !== 'PeakHistory' && stores(x);
  const h = await require('../lib/health').collect();
  assert.strictEqual(h.dealType, null);
  assert.deepStrictEqual(own(h), []);
});

test('lines from before INV numbers were written are still picked up; an INV a void or an edit only names is not', async (t) => {
  quiet(t);
  await A.reset();
  const { V3, V5 } = A.V, rows = db().Invoices, at = '20/12/2026 10:00', log = (reference, detail, event = 'refresh_timeout') => ({ at, source: 'dealtype', event, reference, detail });
  const two = [V3, V5].map((v) => ({ ...rows[0], ...v, dealType: 'New Logo', dealTypeBasis: '', dealKey: '', dealTypeAt: '' })); // typed by hand, never computed
  const typed = () => db().Invoices.filter((r) => [V3.ivNo, V5.ivNo].includes(r.ivNo)).map((r) => (r.dealTypeBasis ? 'computed' : r.dealType));
  seedDb({ Invoices: [...rows, ...two], SyncLog: [log(V3.peakIvId, 'dealtype ค้าง (approve): …')] });
  await dt.after('edit');
  assert.deepStrictEqual(typed(), ['computed', 'New Logo'], 'old line: its reference is the PEAK id of the INV to compute');
  seedDb({ Invoices: [...rows, ...two], SyncLog: [log(`${V3.ivNo},${V5.ivNo}`, `void: x · INV ${V3.ivNo} ดีล ${V3.qtNo}, ${V5.ivNo} ดีล ${V5.qtNo}`, 'refresh_failed')] });
  await dt.after('edit');
  assert.deepStrictEqual(typed(), ['New Logo', 'New Logo'], 'only named, not owed a first type: left to the admin recompute');
  seedDb({ SyncLog: [log(`${V3.ivNo},${V5.ivNo}`, `x · คำนวณครั้งแรก: ${V5.peakIvId} · INV ${V3.ivNo} ดีล ${V3.qtNo}, ${V5.ivNo} ดีล ${V5.qtNo}`)] });
  await dt.after('edit');
  assert.deepStrictEqual(typed(), ['New Logo', 'computed']);
});

test('a history pull of 100 INVs cut off names every one of them', async (t) => {
  quiet(t);
  await A.reset();
  const many = Array.from({ length: 100 }, (_, i) => ({ ivNo: `IV-202512${String(i).padStart(5, '0')}`, peakIvId: '3f2b8c1e-0000-4000-8000-' + String(i).padStart(12, '0'), qtNo: `QO-202512${String(i).padStart(5, '0')}` }));
  setPeak((s) => { s.step = { hang: true, cap: 60 }; });
  await dt.after('history_pull', [], many);
  setPeak((s) => { s.step = {}; });
  const [l, ...others] = stepLogs('refresh_timeout'), more = stepLogs('refresh_timeout_more');
  assert.strictEqual(others.length, 0, 'one run, one refresh_timeout line');
  assert.strictEqual(l.reference, many.map((r) => r.ivNo).join(','));
  assert.deepStrictEqual([l, ...more].flatMap((x) => x.detail.split('INV ').pop().split(', ')), many.map((r) => `${r.ivNo} ดีล ${r.qtNo}`), 'none cut off or left out');
  for (const x of more) assert.strictEqual(x.reference, x.detail.slice(4).split(', ').map((y) => y.split(' ')[0]).join(','));
});

test('maxCalls goes from the admin action to the pull', async (t) => {
  quiet(t);
  await A.reset();
  const pull = (maxCalls) => A.admin('db_peak_history', { from: '2026-12-01', to: '2026-12-31', maxCalls });
  assert.strictEqual((await pull('ten'))[0], 400);
  A.add(A.pk(A.V.V3), A.pk(A.V.V5));
  let [s, j] = await pull(3); // 2 lists + 2 documents
  assert.deepStrictEqual([s, j.history.truncated, db().PeakHistory.length], [200, true, 0]);
  [s, j] = await pull(10);
  assert.deepStrictEqual([s, j.history.truncated, j.history.added, db().PeakHistory.length], [200, false, 2, 2]);
});
