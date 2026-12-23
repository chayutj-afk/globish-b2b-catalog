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
  assert.deepStrictEqual(calls, [['peak_auto', ['v7']]]);
});
