// The --mine-qt demo data gives every "คำขอของฉัน" status filter option at least one row,
// read through the real GET /api/requests and the filter code in request.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mine-qt-'));
process.env.HUB_MODE = 'mock';
process.env.HUB_MOCK_FILE = path.join(tmp, 'db.json');
process.env.PEAK_MODE = 'off';
fs.writeFileSync(process.env.HUB_MOCK_FILE, JSON.stringify({ SalesPerf: [['B2B-S001', 'Demo sales']] }));
global.fetch = async () => { throw Error('offline'); };
const hub = require('../lib/hub'), users = require('../lib/users');
const sales = { email: 'sales@example.invalid', name: 'Demo sales', role: 'sales', perms: users.ROLE_PERMS.sales, team: 'both' };
users.requireUser = async () => sales;
const fixture = require('./mine-qt-fixture.cjs');

const html = fs.readFileSync(require.resolve('../request.html'), 'utf8');
const options = [...html.match(/<select id="mq-st"[\s\S]*?<\/select>/)[0].matchAll(/<option value="([^"]*)">/g)].map((m) => m[1]);
const body = html.slice(html.indexOf('const shownQ = allQ.filter((q) => {'), html.indexOf('MINE_N.qt ='));
const pick = (rows, qs) => vm.runInNewContext(`const allQ = rows; ${body}; shownQ.map((q) => q.requestId)`, {
  rows, qs, qq: '', whoOk: () => true,
  QT_LIVE: ['qt_approved', 'accepted', 'iv_requested', 'iv_issued'],
  qtLeft: (q) => Math.round((Number(q.totalPreVat) - Number(q.invoicedPreVat || 0)) * 100) / 100,
});

test('mine-qt fixture fills each of the 5 status filter options', async () => {
  await hub.appendRows('Users', [{ ...sales, perms: '', salesPerf: 'B2B-S001' }]);
  await fixture(hub, { requestedBy: sales.email, salesName: sales.name, taxId: '0105555555554' });
  let out;
  await require('../api/requests.js')({ method: 'GET', query: {}, headers: {} },
    { setHeader() {}, status() { return this; }, json(o) { out = o; } });
  assert.ok(out && out.ok, 'GET /api/requests answered');
  const rows = out.requests;
  assert.deepEqual(options, ['', 'ready', 'left', 'full', 'wait']);
  const got = Object.fromEntries(options.map((o) => [o, pick(rows, o).sort()]));
  assert.deepEqual(got, {
    '': ['QTM-DRAFT', 'QTM-FULL', 'QTM-LEFT', 'QTM-READY', 'QTM-REJ', 'QTM-WAIT'],
    ready: ['QTM-READY'],
    left: ['QTM-LEFT', 'QTM-READY'],
    full: ['QTM-FULL'],
    wait: ['QTM-DRAFT', 'QTM-WAIT'],
  });
  assert.deepEqual(Object.fromEntries(rows.filter((r) => fixture.INVOICED[r.requestId]).map((r) => [r.requestId, Number(r.invoicedPreVat)])), fixture.INVOICED);
  assert.ok(rows.every((r) => r.requestedBy === sales.email));
});
