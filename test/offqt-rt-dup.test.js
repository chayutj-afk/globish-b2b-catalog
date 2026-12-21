// Two guards that could be skipped (mock hub, PEAK off, fetch blocked: nothing leaves the machine):
//  1. INV "QT นอกระบบ": typing the number of a QT the app knows but accounting has NOT approved
//     (Draft in PEAK, rejected, cancelled) must not pass as an outside QT with no approval or balance check.
//  2. RT pending-duplicate check: compare the amount after discount, so the same money asked twice is caught
//     even when the price/discount split differs, and a different net is not called "the same amount".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offqt-rt-'));
process.env.HUB_MODE = 'mock';
process.env.HUB_MOCK_FILE = path.join(tmp, 'db.json');
process.env.PEAK_MODE = 'off';
fs.writeFileSync(process.env.HUB_MOCK_FILE, JSON.stringify({ SalesPerf: [['B2B-S001', 'Demo sales']] }));
global.fetch = async () => { throw Error('offline'); };
const hub = require('../lib/hub'), users = require('../lib/users');
const sales = { email: 'sales@example.invalid', name: 'Demo sales', role: 'sales', perms: users.ROLE_PERMS.sales, team: 'both' };
users.requireUser = async () => sales;
const fixture = require('./mine-qt-fixture.cjs');
const ivApi = require('../api/invoice-requests.js');
const HDR = { origin: 'http://localhost:1', host: 'localhost:1' };

async function call(body) {
  let status = 200, out;
  await ivApi({ method: 'POST', query: {}, headers: HDR, body }, { setHeader() {}, status(s) { status = s; return this; }, json(o) { out = o; }, end() {} });
  return { status, out, err: String((out && (out.error || out.message)) || '') };
}
const rows = async (t) => hub.readTable(t);
const offInv = (qtNo, amount) => ({
  qtNo, offReason: 'QT ปีก่อน', customerType: 'B2B', company: 'Demo Co', taxId: '0105555555554', opportunityId: 'CRM-OPP-2026-00001',
  poNeeded: 'no', financeContact: 'A', financeEmail: 'a@example.invalid', financePhone: '0812345678', whtRate: '3',
  evidenceType: 'QT ที่ลูกค้าเซ็นแล้ว', file: { name: 'qt.pdf', type: 'application/pdf', data: 'JVBERi0=' },
  invoices: [{ students: 5, wantedIssueDate: '2026-12-20', creditTermDays: 30, originalDoc: 'unknown', amountPreVat: amount }],
});
const rt = (price, discount, extra = {}) => ({
  action: 'receipt', customerType: 'B2C', docKind: 'person', billName: 'Demo Learner', taxId: '1100000000001', address: '1 Demo Road 10110',
  whStudent: 'Demo Learner', packages: 'WH-DEMO', price, discount, whtRate: '0', paidDate: '2026-12-20', deliveryChannel: 'sales', docLang: 'TH', ...extra,
});

test.before(async () => {
  await hub.appendRows('Users', [{ ...sales, perms: '', salesPerf: 'B2B-S001' }]);
  await fixture(hub, { requestedBy: sales.email, salesName: sales.name, taxId: '0105555555554' });
  await hub.appendRows('Requests', [{ requestId: 'QTM-VOID', requestedBy: sales.email, status: 'cancelled', peakQtNo: 'QO-20261200206', segment: 'B2B', vatMode: 'excl', totalPreVat: 1000 }]);
});

test('INV QT นอกระบบ: a known QT that is not approved cannot be billed as an outside QT', async () => {
  const before = (await rows('InvoiceRequests')).length;
  for (const no of ['QO-20261200205', ' qo-20261200205 ', 'QO-20261200206']) {
    const r = await call(offInv(no, 1000));
    assert.equal(r.status, 409, `${no}: ${r.err}`);
    assert.match(r.err, /ยังไม่ได้อนุมัติ|ยกเลิก/);
  }
  assert.equal((await rows('InvoiceRequests')).length, before, 'nothing written');
});

test('INV QT นอกระบบ: a QT the app does not know still goes in with its reason; an approved one is linked', async () => {
  const outside = await call(offInv('QO-20251100001', 1000));
  assert.equal(outside.status, 200, outside.err);
  const row = (await rows('InvoiceRequests')).find((x) => x.qtNo === 'QO-20251100001');
  assert.equal(row.requestId, '');
  assert.match(row.overReason, /QT นอกระบบ: QT ปีก่อน/);
  const linked = await call(offInv('QO-20261200201', 1000));
  assert.equal(linked.status, 200, linked.err);
  assert.equal((await rows('InvoiceRequests')).find((x) => x.qtNo === 'QO-20261200201').requestId, 'QTM-READY');
});

test('RT duplicate check uses the amount after discount', async () => {
  const first = await call(rt(10000, 1000));
  assert.equal(first.status, 200, first.err);
  const sameNet = await call(rt(9000, 0));
  assert.equal(sameNet.status, 409, 'same 9,000 net asked again: ' + sameNet.err);
  assert.equal(sameNet.out.matches[0].amount, 9000, 'the warning shows the net amount');
  const otherNet = await call(rt(10000, 2000));
  assert.equal(otherNet.status, 200, 'different net (8,000) is not the same money: ' + otherNet.err);
  assert.equal((await rows('ReceiptRequests')).length, 2);
});
