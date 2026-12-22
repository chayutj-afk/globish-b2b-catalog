// RT duplicate entries carry the earlier customer's name, so the box can name it even when the INV was issued
// outside the app (Sales cannot read the AR view). Mock hub, PEAK off, fetch blocked: made-up data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-twin-name-'));
process.env.HUB_MODE = 'mock';
process.env.HUB_MOCK_FILE = path.join(tmp, 'db.json');
process.env.PEAK_MODE = 'off';
fs.writeFileSync(process.env.HUB_MOCK_FILE, JSON.stringify({ SalesPerf: [['B2B-S001', 'Demo sales']] }));
global.fetch = async () => { throw Error('offline'); };
const hub = require('../lib/hub'), users = require('../lib/users');
const sales = { email: 'sales@example.invalid', name: 'Demo sales', role: 'sales', perms: users.ROLE_PERMS.sales, team: 'both' };
users.requireUser = async () => sales;
const ivApi = require('../api/invoice-requests.js');
const HDR = { origin: 'http://localhost:1', host: 'localhost:1' };
async function call(body) {
  let status = 200, out;
  await ivApi({ method: 'POST', query: {}, headers: HDR, body }, { setHeader() {}, status(s) { status = s; return this; }, json(o) { out = o; }, end() {} });
  return { status, out, err: String((out && (out.error || out.message)) || '') };
}
const TAX = '0105555555579';
const rt = (price, billName = 'Demo Typed Name') => ({
  action: 'receipt', customerType: 'B2B', docKind: 'company', billName, taxId: TAX, branch: '00000',
  address: '1 Demo Road 10110', whStudent: 'Demo Learner', packages: 'WH-DEMO', price, discount: 0, whtRate: '0',
  paidDate: '2026-12-20', deliveryChannel: 'sales', docLang: 'TH',
});
test.before(async () => {
  await hub.appendRows('Users', [{ ...sales, perms: '', salesPerf: 'B2B-S001' }]);
  await hub.appendRows('Invoices', [
    { ivNo: 'IV-20261200911', segment: 'B2B', taxId: TAX, company: 'Demo Outside Co', preVat: 5000, docStatus: 'Active', paidDate: '20/12/2026', rtNo: 'RT-20261200911' },
  ]);
});
test('RT twin from an INV issued outside the app carries the INV company name', async () => {
  const r = await call(rt(5000));
  assert.equal(r.status, 409, r.err);
  assert.equal(r.out.issued[0].rtNo, 'RT-20261200911');
  assert.equal(r.out.issued[0].name, 'Demo Outside Co');
});
