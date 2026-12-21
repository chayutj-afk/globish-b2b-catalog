// API side of the 3 buttons on a QT card in "คำขอของฉัน" (data from the --mine-qt fixture):
//   ✏️ ขอแก้ไข QT        → POST /api/invoice-requests {action:'edit'}
//   🧾 ขอ INV จาก QT นี้  → POST /api/invoice-requests (balance and status guards)
//   ↻ สร้างคำขอใหม่จากข้อมูลเดิม → POST /api/requests {replaces}
// Mock hub, PEAK off, fetch blocked: nothing leaves the machine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-card-'));
process.env.HUB_MODE = 'mock';
process.env.HUB_MOCK_FILE = path.join(tmp, 'db.json');
process.env.PEAK_MODE = 'off';
fs.writeFileSync(process.env.HUB_MOCK_FILE, JSON.stringify({ SalesPerf: [['B2B-S001', 'Demo sales']] }));
global.fetch = async () => { throw Error('offline'); };
const hub = require('../lib/hub'), users = require('../lib/users');
const sales = { email: 'sales@example.invalid', name: 'Demo sales', role: 'sales', perms: users.ROLE_PERMS.sales, team: 'both' };
const other = { email: 'other@example.invalid', name: 'Other sales', role: 'sales', perms: users.ROLE_PERMS.sales, team: 'both' };
let who = sales;
users.requireUser = async () => who;
const fixture = require('./mine-qt-fixture.cjs');
const ivApi = require('../api/invoice-requests.js'), qtApi = require('../api/requests.js');
const HDR = { origin: 'http://localhost:1', host: 'localhost:1' };

async function call(api, method, body, as = sales) {
  who = as;
  let status = 200, out;
  await api({ method, query: {}, headers: HDR, body }, { setHeader() {}, status(s) { status = s; return this; }, json(o) { out = o; }, end() {} });
  return { status, out, err: String((out && (out.error || out.message)) || '') };
}
const L = { students: 5, wantedIssueDate: '2026-12-20', creditTermDays: 30, originalDoc: 'unknown' };
const inv = (q, amount, extra = {}) => ({
  requestId: q.requestId, qtNo: q.peakQtNo, company: q.company, taxId: '0105555555554', opportunityId: 'CRM-OPP-2026-00001',
  poNeeded: 'no', financeContact: 'A', financeEmail: 'a@example.invalid', financePhone: '0812345678', whtRate: '3',
  evidenceType: 'QT ที่ลูกค้าเซ็นแล้ว', file: { name: 'qt.pdf', type: 'application/pdf', data: 'JVBERi0=' },
  invoices: [{ ...L, amountPreVat: amount }], ...extra,
});
const rows = async (t) => hub.readTable(t);
const qt = async (id) => (await rows('Requests')).find((x) => x.requestId === id);

test.before(async () => {
  await hub.appendRows('Users', [{ ...sales, perms: '', salesPerf: 'B2B-S001' }, { ...other, perms: '', salesPerf: 'B2B-S001' }]);
  await fixture(hub, { requestedBy: sales.email, salesName: sales.name, taxId: '0105555555554' });
});

test('fixture: a rejected QT keeps its reason in peakNote (as the reject action saves it), not in the sales note', async () => {
  const r = await qt('QTM-REJ');
  assert.match(r.peakNote, /Demo reject reason/);
  assert.equal(r.note, '');
});

test('🧾 ขอ INV: status and balance guards on the QT cards', async () => {
  const full = await call(ivApi, 'POST', inv(await qt('QTM-FULL'), 1000));
  assert.equal(full.status, 409, full.err);
  assert.match(full.err, /ครบยอดแล้ว/);
  const wait = await call(ivApi, 'POST', inv({ ...(await qt('QTM-WAIT')), peakQtNo: 'QO-20261200204' }, 1000));
  assert.equal(wait.status, 409, 'QT not approved in PEAK yet: ' + wait.err);
  const notMine = await call(ivApi, 'POST', inv(await qt('QTM-LEFT'), 1000), other);
  assert.match(notMine.err, /ไม่พบคำขอใบเสนอราคา/, 'another sales cannot bill my QT');
  const over = await call(ivApi, 'POST', inv(await qt('QTM-LEFT'), 15000.01));
  assert.match(over.err, /เกินยอด QT/, 'more than the 15,000 left needs a reason');
  const before = (await rows('InvoiceRequests')).length;
  const ok = await call(ivApi, 'POST', inv(await qt('QTM-LEFT'), 15000));
  assert.equal(ok.status, 200, ok.err);
  assert.equal((await rows('InvoiceRequests')).length, before + 1);
  const twice = await call(ivApi, 'POST', inv(await qt('QTM-LEFT'), 15000));
  assert.equal(twice.status, 409, 'same QT twice: ' + twice.err);
  assert.equal((await rows('InvoiceRequests')).length, before + 1, 'nothing written by the refused calls');
});

test('✏️ ขอแก้ไข QT: one pending edit per QT, none once INV was asked, and it blocks a new INV', async () => {
  const ready = await qt('QTM-READY');
  const body = { action: 'edit', docType: 'QT', docNo: ready.peakQtNo, refId: ready.requestId, company: ready.company, detail: 'เปลี่ยนวันที่ใน QT' };
  const first = await call(ivApi, 'POST', body);
  assert.equal(first.status, 200, first.err);
  assert.match(first.out.editId, /^EDIT/);
  const again = await call(ivApi, 'POST', body);
  assert.equal(again.status, 409, 'second click while the first waits: ' + again.err);
  const edits = (await rows('EditRequests')).filter((x) => x.docNo === ready.peakQtNo);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].requestedBy, sales.email);
  assert.equal(edits[0].status, 'new');
  assert.equal(edits[0].detail, 'เปลี่ยนวันที่ใน QT');
  const blocked = await call(ivApi, 'POST', inv(ready, 1000));
  assert.equal(blocked.status, 409, blocked.err);
  assert.match(blocked.err, /คำขอแก้ไขที่รอฝ่ายบัญชี/);
  const left = await qt('QTM-LEFT');
  const billed = await call(ivApi, 'POST', { ...body, docNo: left.peakQtNo, refId: left.requestId });
  assert.equal(billed.status, 409, 'a QT with INV requests cannot be edited: ' + billed.err);
  const short = await call(ivApi, 'POST', { ...body, docNo: 'QO-20261200299', detail: 'abc' });
  assert.equal(short.status, 400, short.err);
});

test('↻ สร้างคำขอใหม่จากข้อมูลเดิม: only the owner, only a rejected QT, only once', async () => {
  const base = { customerType: 'B2B', dealType: 'New Logo', opportunityId: 'CRM-OPP-2026-00001', company: 'Demo QT REJ', taxId: '0105555555554', branch: '00000',
    clientCode: 'C14888', docLang: 'TH', wantedQtDate: '2026-12-20', creditTermDays: 30, whtRate: '3', poNeeded: 'no', customerEmail: 'a@example.invalid',
    items: [{ kind: 'catalog', packageId: 'PVTK-03-18-GB', qty: 21 }] };
  const notRejected = await call(qtApi, 'POST', { ...base, replaces: 'QTM-READY' });
  assert.match(notRejected.err, /ต้องเป็นของคุณและอยู่ในสถานะตีกลับ/);
  const notMine = await call(qtApi, 'POST', { ...base, replaces: 'QTM-REJ' }, other);
  assert.match(notMine.err, /ต้องเป็นของคุณและอยู่ในสถานะตีกลับ/);
  await hub.appendRows('Requests', [{ requestId: 'QTM-REJ2', replaces: 'QTM-REJ', requestedBy: sales.email, status: 'new', createdAt: '01/01/2026 00:00' }]);
  const twice = await call(qtApi, 'POST', { ...base, replaces: 'QTM-REJ' });
  assert.equal(twice.status, 409, twice.err);
  assert.match(twice.err, /ถูกสร้างใหม่ไปแล้ว/);
});
