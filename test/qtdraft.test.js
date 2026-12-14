// lib/documents/qtdraft.js with a stubbed PEAK client: what the app sends and how it reads PEAK's answer.
const test = require('node:test');
const assert = require('node:assert');
const peak = require('../lib/core/peak');
const qtdraft = require('../lib/documents/qtdraft');

function stub(over = {}) {
  const calls = { create: [], classify: [] };
  Object.assign(peak, {
    findContacts: async () => [{ id: 'c1', code: 'C14889', taxNumber: '1999999990011', branchCode: '00000' }],
    findQuotationByReference: async () => null,
    createQuotationDraft: async (body) => { calls.create.push(body); return { id: 'q1', code: 'QO-1' }; },
    getQuotation: async () => ({ id: 'q1', preTaxAmount: 16728.97, netAmount: 17900, documentLink: 'https://doc.peakaccount.com/x', products: [{ productId: 'p1', productCode: '5136', accountCode: '410235' }] }),
    getService: async () => ({ sellAccount: '410235' }),
    classify: async (...a) => { calls.classify.push(a); return {}; },
    ...over,
  });
  return calls;
}
const row = { requestId: 'REQ-1', segment: 'B2C', taxId: '1999999990011', branch: '00000', clientCode: 'C14889', vatMode: 'incl', totalPreVat: '16,728.97', totalInclVat: '17,900.00', whtRate: '3', wantedQtDate: '12/11/2026', requestedBy: 's@globish.co.th', opportunityId: 'CRM-OPP-1' };
const lines = [{ requestId: 'REQ-1', line: '1', peakServiceCode: '5136', description: 'pkg', qty: '1', unitPrice: '17,900', discount: '0', salesNote: '', freebie: '', qtDescription: '' }];
const users = [{ email: 's@globish.co.th', salesPerf: 'B2C-S001' }];

test('VAT-inclusive request → Draft with taxStatus 1, WHT on pre-VAT, tags and G012/G013/G014', async () => {
  const calls = stub();
  const r = await qtdraft.createForRequest(row, lines, users);
  assert.equal(r.fields.status, 'qt_draft');
  assert.equal(r.fields.peakQtNo, 'QO-1');
  assert.match(r.fields.peakNote, /ราคารวม VAT/);
  const q = calls.create[0].PeakQuotations.quotations[0];
  assert.equal(q.taxStatus, 1);
  assert.equal(q.contactCode, 'C14889');
  assert.equal(q.issuedDate, '20261112');
  assert.equal(q.status, 'Draft');
  assert.deepEqual(q.tags, ['CRM-OPP-1', 'REQ-1']);
  assert.equal(q.products[0].withHoldingTaxAmount, '501.87');
  assert.deepEqual(calls.classify.map((c) => [c[2], c[3]]), [['G012', 'G012-00001'], ['G013', 'G013-00002'], ['G014', 'B2C-S001']]);
});

test('account code different from the service → qt_error with the line', async () => {
  stub({ getService: async () => ({ sellAccount: '410201' }) });
  const r = await qtdraft.createForRequest(row, lines, users);
  assert.equal(r.fields.status, 'qt_error');
  assert.match(r.fields.peakNote, /5136 ได้ 410235 ควรเป็น 410201/);
  assert.equal(r.fields.peakQtId, 'q1');
});

test('amount different in PEAK → qt_error', async () => {
  stub({ getQuotation: async () => ({ preTaxAmount: 17900, netAmount: 19153, products: [] }) });
  const r = await qtdraft.createForRequest(row, lines, users);
  assert.equal(r.fields.status, 'qt_error');
  assert.match(r.fields.peakNote, /ยอดใน PEAK ไม่ตรง/);
});

test('no / several contacts → needs_contact; missing service code → needs_service_code; note → deferred', async () => {
  stub({ findContacts: async () => [] });
  assert.equal((await qtdraft.createForRequest(row, lines, users)).fields.status, 'needs_contact');
  stub({ findContacts: async () => [{ code: 'C1', taxNumber: '1999999990011' }, { code: 'C2', taxNumber: '1999999990011' }] });
  assert.match((await qtdraft.createForRequest(row, lines, users)).fields.peakNote, /2 รหัส/);
  stub();
  assert.equal((await qtdraft.createForRequest(row, [{ ...lines[0], peakServiceCode: '' }], users)).fields.status, 'needs_service_code');
  assert.equal((await qtdraft.createForRequest(row, [{ ...lines[0], salesNote: 'เรียน ม.ค.' }], users)).defer, 'nokey');
});

test('B2B before VAT → taxStatus 0, exact pre-VAT check', async () => {
  const calls = stub({ getQuotation: async () => ({ preTaxAmount: 16000, netAmount: 17120, products: [] }) });
  const r = await qtdraft.createForRequest({ ...row, segment: 'B2B', vatMode: 'excl', totalPreVat: '16,000', totalInclVat: '17,120' }, [{ ...lines[0], unitPrice: '3200', qty: '5' }], users);
  assert.equal(r.fields.status, 'qt_draft');
  assert.equal(calls.create[0].PeakQuotations.quotations[0].taxStatus, 0);
});

test('customer not in PEAK + new-customer details → contact created first, then the Draft', async () => {
  const made = [];
  const calls = stub({ findContacts: async () => [], createContact: async (c) => { made.push(c); return { id: 'n1', code: 'C20001', name: c.name }; } });
  const nc = JSON.stringify({ type: 2, address: '1 ถนนสุขุมวิท', province: 'กรุงเทพมหานคร', postCode: '10110' });
  const r = await qtdraft.createForRequest({ ...row, clientCode: '', company: 'บริษัท ใหม่ จำกัด', customerEmail: 'a@b.co', newContact: nc }, lines, users);
  assert.equal(r.fields.status, 'qt_draft');
  assert.equal(r.fields.clientCode, 'C20001');
  assert.match(r.fields.peakNote, /สร้างลูกค้าใหม่ใน PEAK C20001/);
  assert.deepEqual([made[0].name, made[0].type, made[0].taxNumber, made[0].branchCode, made[0].contactFinanceType], ['ใหม่', 2, '1999999990011', '00000', 1]);
  assert.equal(calls.create[0].PeakQuotations.quotations[0].contactCode, 'C20001');
  // A request with notes is still deferred to the sync, but the contact is already made.
  const d = await qtdraft.createForRequest({ ...row, clientCode: '', company: 'X', newContact: nc }, [{ ...lines[0], salesNote: 'n' }], users);
  assert.equal(d.defer, 'nokey');
  assert.equal(d.fields.clientCode, 'C20001');
});

test('new-customer details are checked', () => {
  const nc = require('../lib/documents/newcontact');
  assert.throws(() => nc.clean({ type: 99 }), /ประเภทลูกค้า/);
  assert.throws(() => nc.clean({ type: 5, address: 'a', province: 'b', postCode: '10110' }), /คำนำหน้า/);
  assert.throws(() => nc.clean({ type: 2, address: 'a', province: 'b', postCode: '101' }), /5 หลัก/);
  assert.deepEqual(nc.clean({ type: '2', address: ' a ', province: 'b', postCode: '10110', prefixNameType: '2' }), { type: 2, address: 'a', province: 'b', postCode: '10110' });
});

test('sales note + Claude API key → description written now, Draft made; contradiction → needs_review', async () => {
  const calls = stub();
  const orig = global.fetch; process.env.ANTHROPIC_API_KEY = 'test';
  let reply = { ok: true, description: 'pkg เริ่มเรียนเดือนมกราคม\nของแถม: หนังสือ 1 เล่ม' };
  global.fetch = async (url, opt) => { calls.api = JSON.parse(opt.body); return { ok: true, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(reply) }] }) }; };
  try {
    const l = [{ ...lines[0], salesNote: 'เรียน ม.ค.', freebie: 'หนังสือ 1 เล่ม' }];
    const r = await qtdraft.createForRequest(row, l, users);
    assert.equal(r.fields.status, 'qt_draft');
    assert.match(calls.api.messages[0].content, /NOTE:\nเรียน ม.ค./);
    assert.equal(calls.create[0].PeakQuotations.quotations[0].products[0].description, reply.description);
    reply = { ok: false, reason: 'ชั่วโมงเรียนไม่ตรงกับแพ็กเกจ' };
    const r2 = await qtdraft.createForRequest(row, [{ ...lines[0], salesNote: '40 ชม.' }], users);
    assert.equal(r2.fields.status, 'needs_review');
    global.fetch = async () => { throw new Error('down'); };
    assert.equal((await qtdraft.createForRequest(row, [{ ...lines[0], salesNote: 'x' }], users)).defer, 'notes');
  } finally { global.fetch = orig; delete process.env.ANTHROPIC_API_KEY; }
});

test('QT edited in PEAK → RequestLines qty / price / discount follow PEAK', async () => {
  const hub = require('../lib/core/hub'); const writes = [];
  const oRead = hub.readTable, oUpd = hub.updateRow;
  hub.readTable = async () => [{ _row: 7, requestId: 'REQ-1', line: '1', peakServiceCode: '5136', qty: '5', unitPrice: '14,500', discount: '0' }];
  hub.updateRow = async (t, r, f) => { writes.push([t, r, f]); };
  try {
    const { syncFromPeak } = require('../lib/documents/qtlines');
    const r = await syncFromPeak('REQ-1', { products: [{ productCode: '5136', quantity: 10, price: 15515, discount: 0 }] });
    assert.equal(r.changed, 1);
    assert.deepEqual(writes[0], ['RequestLines', 7, { qty: 10, unitPrice: 15515 }]);
    assert.equal((await syncFromPeak('REQ-1', { products: [{ productCode: 'X', quantity: 1, price: 1 }] })).changed, 0);
  } finally { hub.readTable = oRead; hub.updateRow = oUpd; }
});

test('Draft made, then PEAK busy while checking it → qt_error that keeps the QT number (no second Draft on retry)', async () => {
  stub({ getQuotation: async () => { throw new Error('PEAK 503 Service Unavailable'); } });
  const r = await qtdraft.createForRequest(row, lines, users);
  assert.equal(r.fields.status, 'qt_error');
  assert.equal(r.fields.peakQtNo, 'QO-1');
  assert.equal(r.fields.peakQtId, 'q1');
  assert.match(r.fields.peakNote, /ห้ามสร้างใหม่/);
  stub({ classify: async () => { const e = new Error('rate'); e.rateLimited = true; throw e; }, getService: async () => { throw new Error('PEAK 502'); } });
  const r2 = await qtdraft.createForRequest(row, lines, users);
  assert.equal(r2.fields.status, 'qt_error');
  assert.equal(r2.fields.peakQtId, 'q1');
});

test('amountProblem compares the QT with the request totals', () => {
  assert.equal(qtdraft.amountProblem({ preTaxAmount: 16728.97, netAmount: 17900 }, row), '');
  assert.match(qtdraft.amountProblem({ preTaxAmount: 15000, netAmount: 16050 }, row), /16050/);
  const b2b = { ...row, segment: 'B2B', vatMode: 'excl', totalPreVat: '16,000' };
  assert.equal(qtdraft.amountProblem({ preTaxAmount: 16000, netAmount: 17120 }, b2b), '');
  assert.match(qtdraft.amountProblem({ preTaxAmount: 15000, netAmount: 16050 }, b2b), /15000/);
});

test('create unanswered (slow / 5xx / no document) → qt_error asking to check PEAK; a 4xx or 429 is passed on', async () => {
  for (const err of [Object.assign(new Error('PEAK ตอบช้าเกินไป (เกิน 12 วินาที)'), { slow: true }), new Error('PEAK 502: bad gateway'), new Error('PEAK ไม่ส่งเอกสารที่สร้างกลับมา'), new Error('fetch failed')]) {
    stub({ createQuotationDraft: async () => { throw err; } });
    const r = await qtdraft.createForRequest(row, lines, users);
    assert.equal(r.fields.status, 'qt_error', err.message);
    assert.match(r.fields.peakNote, /อาจสร้างไปแล้ว/);
  }
  stub({ createQuotationDraft: async () => { throw new Error('PEAK 400: bad body'); } });
  await assert.rejects(qtdraft.createForRequest(row, lines, users), /PEAK 400/);
  stub({ createQuotationDraft: async () => { throw Object.assign(new Error('PEAK 429'), { rateLimited: true }); } });
  await assert.rejects(qtdraft.createForRequest(row, lines, users), /429/);
});

test('a QT for this request already in PEAK → used, no second Draft', async () => {
  const calls = stub({ findQuotationByReference: async (ref) => (ref === 'REQ-1' ? { id: 'q1', code: 'QO-1', reference: 'REQ-1', status: 'Draft' } : null) });
  const r = await qtdraft.createForRequest(row, lines, users);
  assert.equal(calls.create.length, 0);
  assert.equal(r.fields.status, 'qt_draft');
  assert.equal(r.fields.peakQtId, 'q1');
  assert.match(r.fields.peakNote, /อยู่แล้ว/);
});

test('lookup skips QTs the request already voided; a QT found approved in PEAK → qt_approved with PEAK totals', async () => {
  let skipSeen = null;
  const calls = stub({ findQuotationByReference: async (ref, skip) => { skipSeen = skip; return null; } });
  await qtdraft.createForRequest({ ...row, voidedQts: 'QO-OLD|qOld' }, lines, users);
  assert.equal(skipSeen, 'QO-OLD|qOld');
  assert.equal(calls.create.length, 1);
  const q9 = { id: 'q9', code: 'QO-9', status: 'Approve', preTaxAmount: 15887.85, netAmount: 17000, products: [] };
  const c2 = stub({ findQuotationByReference: async () => q9, getQuotation: async (id) => (id === 'q9' ? q9 : null) });
  const r = await qtdraft.createForRequest(row, lines, users);
  assert.equal(c2.create.length, 0);
  assert.equal(r.fields.status, 'qt_approved');
  assert.equal(r.fields.peakQtId, 'q9');
  assert.equal(r.fields.totalInclVat, 17000);
});
