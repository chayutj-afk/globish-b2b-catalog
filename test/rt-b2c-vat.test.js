// RT vs receipt already issued from an INV (Invoices row): the INV keeps its amount before VAT, while a receipt
// request is typed in its customer type's basis. B2C / B2E / MaoMao / Others are VAT-inclusive (in PEAK too), so the
// INV side must be compared VAT-inclusive for them; B2B / B2S stay before VAT.
// Mock hub, PEAK off, fetch blocked: nothing leaves the machine. Made-up data only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-b2c-vat-'));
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
const B2C_TAX = '1100000000002', B2B_TAX = '0105555555562';
const rt = (customerType, taxId, price, discount = 0) => ({
  action: 'receipt', customerType, docKind: customerType === 'B2B' ? 'company' : 'person', billName: 'Demo ' + customerType, taxId, branch: '00000',
  address: '1 Demo Road 10110', whStudent: 'Demo Learner', packages: 'WH-DEMO', price, discount, whtRate: '0',
  paidDate: '2026-12-20', deliveryChannel: 'sales', docLang: 'TH',
});

test.before(async () => {
  await hub.appendRows('Users', [{ ...sales, perms: '', salesPerf: 'B2B-S001' }]);
  await hub.appendRows('Invoices', [
    // B2C INV of 10,000 incl. VAT (9,345.79 before VAT), paid 20/12, receipt out.
    { ivNo: 'IV-20261200901', segment: 'B2C', taxId: B2C_TAX, company: 'Demo B2C', preVat: 9345.79, docStatus: 'Active', paidDate: '20/12/2026', rtNo: 'RT-20261200901' },
    // B2C INV of 1,000 incl. VAT: 934.58 before VAT, 934.58 x 1.07 = 999.9986 (rounding).
    { ivNo: 'IV-20261200902', segment: 'B2C', taxId: B2C_TAX, company: 'Demo B2C', preVat: 934.58, docStatus: 'Active', paidDate: '20/12/2026', rtNo: 'RT-20261200902' },
    // B2B INV of 10,000 before VAT.
    { ivNo: 'IV-20261200903', segment: 'B2B', taxId: B2B_TAX, company: 'Demo B2B', preVat: 10000, docStatus: 'Active', paidDate: '20/12/2026', rtNo: 'RT-20261200903' },
  ]);
});

test('B2C receipt request: matched against the INV amount including VAT', async () => {
  const r = await call(rt('B2C', B2C_TAX, 10000));
  assert.equal(r.status, 409, r.err);
  assert.deepEqual(r.out.issued.map((x) => x.rtNo), ['RT-20261200901']);
  assert.equal(r.out.issued[0].ivNo, 'IV-20261200901');
  const small = await call(rt('B2C', B2C_TAX, 1100, 100));
  assert.equal(small.status, 409, '1,000 incl. VAT after discount: ' + small.err);
  assert.deepEqual(small.out.issued.map((x) => x.rtNo), ['RT-20261200902']);
});

test('B2C receipt request typed at the pre-VAT figure is not the same money', async () => {
  const r = await call(rt('B2C', B2C_TAX, 9345.79));
  assert.equal(r.status, 200, r.err);
});

test('B2B receipt request: still matched before VAT', async () => {
  const r = await call(rt('B2B', B2B_TAX, 10000));
  assert.equal(r.status, 409, r.err);
  assert.deepEqual(r.out.issued.map((x) => x.rtNo), ['RT-20261200903']);
  const incl = await call(rt('B2B', B2B_TAX, 10700));
  assert.equal(incl.status, 200, 'B2B 10,700 is not the 10,000 pre-VAT INV: ' + incl.err);
});
