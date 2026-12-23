// The deal type step at the end of a request (lib/dealtype.js after()), over HTTP: stuck, slow, failing, the database
// gone, and the server killed while it runs. Whatever happens to it, what the request saved, its SyncLog line and its
// chat are already there. The ways in: after-paths.cjs. Order and repair in detail: test/dealtype-after.test.js.
const fs = require('fs');
const { execSync } = require('child_process');
const { call, ok, db, peak, setPeak, done, T } = require('./lib.cjs');
const R = '/tmp/sales-desk-e2e', TRACE = R + '/trace.log', PG = process.env.E2E_DB === 'pg';
const seedDb = (tables) => { const x = JSON.parse(fs.readFileSync(R + '/db.json', 'utf8')); for (const [t, rows] of Object.entries(tables)) x[t] = rows.map((r) => T[t].map((c) => r[c] ?? '')); fs.writeFileSync(R + '/db.json', JSON.stringify(x)); };
const A = require('./after-paths.cjs')({ call, db, peak, setPeak, seedDb });
const lines = () => fs.readFileSync(TRACE, 'utf8').split('\n').filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The one line the step left: how many there are, and does it name the INV and its deal.
const line = (event) => db().SyncLog.filter((l) => l.source === 'dealtype' && l.event === event);
const steps = (event) => line(event).length;
const says = (p, event) => (A.named(p, line(event)[0]) ? '' : ` · INV and deal not named: ${JSON.stringify(line(event)[0] || null)}`);
const owed = async () => { const [s, j] = await call('admin@globish.co.th', 'GET', '/api/users?view=health&fresh=1'); return s === 200 && j.dealType ? j.dealType.refreshTimeout : `health ${s}`; };
const none = (list) => (list && !list.length ? '' : ` · missing: ${list || 'the step never started'}`);

// Send the request with a fault in the step and look at what is stored and sent while the step is still running.
async function start(p, step) {
  await A.reset();
  if (p.prep) await p.prep();
  p.ready();
  setPeak((s) => { s.step = step; });
  fs.writeFileSync(TRACE, '');
  const t0 = Date.now(), r = { waiting: null, status: null };
  const going = p.go().then(([s]) => { r.status = s; r.ms = Date.now() - t0; }, () => { r.status = 'cut off'; r.ms = Date.now() - t0; });
  while (r.status === null && !lines().includes('after start') && Date.now() - t0 < 5000) await sleep(5);
  if (r.status === null && (step.hang || step.slow)) r.waiting = A.missing(p); // else the server is writing the file right now, or cannot read
  r.answer = async (ms) => { await Promise.race([going, sleep(ms)]); setPeak((s) => { s.step = {}; }); return r; };
  return r;
}

(async () => {
  for (const [name, p] of Object.entries(A.PATHS)) {
    let r = await (await start(p, { hang: true, cap: 400 })).answer(5000), left = A.missing(p);
    ok(r.status === 200 && r.ms < 2500 && r.waiting && !r.waiting.length && !left.length && steps('refresh_timeout') === 1, `${name} · stuck: 200 at the limit (${r.ms} ms), all there while it waits${none(r.waiting)}, SyncLog refresh_timeout`);
    ok(!says(p, 'refresh_timeout'), `${name} · stuck: the line names the INV and its deal${says(p, 'refresh_timeout')}`);
    const before = await owed();
    await A.nextRun();
    ok(A.typesOk(p), `${name} · the next run computes what the stuck one did not`);
    const after = await owed();
    ok(before === 1 && after === 0, `${name} · health: ${before} run waiting to be caught up, then ${after}`);
    r = await (await start(p, { fail: true })).answer(5000); left = A.missing(p);
    ok(r.status === 200 && A.inOrder(p, lines()) && !left.length && steps('refresh_failed') === 1, `${name} · failing: 200, save → SyncLog → chat → after()${none(left)}`);
    ok(!says(p, 'refresh_failed'), `${name} · failing: the line names the INV and its deal${says(p, 'refresh_failed')}`);
    r = await (await start(p, { dbGone: true })).answer(5000); left = A.missing(p);
    ok(r.status === 200 && !left.length, `${name} · database gone as it starts: ${r.status}${none(left)}`);
  }

  // The real limit, 20 s of work: one from the screen, one from PEAK.
  for (const name of ['UI แก้ไข: ยกเลิก ให้เซลขอใหม่', 'Webhook void INV']) {
    const p = A.PATHS[name], r = await (await start(p, { slow: 20000 })).answer(25000);
    ok(r.status === 200 && r.ms < 10000 && r.waiting && !r.waiting.length && steps('refresh_timeout') === 1, `${name} · 20 s slow: ${r.status} after ${r.ms} ms (under 10 s)${none(r.waiting)}`);
  }

  // The server killed while the step runs. The database file outlives it only in mock mode (on Postgres the check above,
  // "all there while it waits", is the same thing: it is committed by then).
  if (!PG) for (const [name, p] of Object.entries(A.PATHS)) {
    const r = await start(p, { hang: true });
    execSync('pkill -9 -f "dev-server.mjs 3950"; true');
    await r.answer(3000);
    execSync(`KEEP=1 bash "${__dirname}/start.sh"`, { stdio: 'ignore' });
    const left = A.missing(p), n = peak().chat.length, rows = db().Invoices.length;
    ok(r.status === 'cut off' && !left.length, `${name} · server killed meanwhile: nothing lost${none(left)}`);
    if (p.webhook) { const [s, j] = await p.go(); ok(s === 200 && db().Invoices.length === rows && !A.missing(p).length && peak().chat.length === n, `${name} · PEAK sends it again (${(j.results || [s])[0]}): no second row, no second message`); }
    await A.admin('db_dealtype_recompute', { dryRun: false });
    ok(A.typesOk(p), `${name} · the admin recompute sets the deal types`);
  }
  done();
})().catch((e) => { ok(false, 'crashed: ' + e.stack); done(); });
