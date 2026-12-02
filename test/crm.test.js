const test = require('node:test');
const L = { students: 5, wantedIssueDate: '2026-11-20', creditTermDays: 30, originalDoc: 'unknown' };
const assert = require('node:assert');
const { normaliseOppId, OPP_RE } = require('../lib/core/crm');
const { validate } = require('../api/requests.js')._test;
const inv = require('../api/invoice-requests.js')._test;

test('Opportunity ID is normalised from typed text or a pasted CRM link', () => {
  assert.equal(normaliseOppId(' crm-opp-2026-00123 '), 'CRM-OPP-2026-00123');
  assert.equal(normaliseOppId('https://globish-b2b.s.frappe.cloud/app/opportunity/CRM-OPP-2025-01067'), 'CRM-OPP-2025-01067');
  assert.ok(!OPP_RE.test(normaliseOppId('OPP-123')));
  // a lead that is not converted yet: the Lead ID, same shape
  assert.equal(normaliseOppId('https://globish-b2b.s.frappe.cloud/app/lead/crm-lead-2026-14563'), 'CRM-LEAD-2026-14563');
  assert.ok(OPP_RE.test('CRM-LEAD-2026-14563'));
  assert.ok(!OPP_RE.test('CRM-DEAL-2026-14563'));
});

const qt = { segment: 'B2B', dealType: 'Retention', company: 'Co', taxId: '0105555555554', docLang: 'TH', wantedQtDate: '2026-11-15', creditTermDays: 30, whtRate: '3', customerEmail: 'a@b.co', items: [{ packageId: 'SPD-03-36', students: 10 }] };
const svc = [{ kind: 'service', code: '3822', name: 'Essential', qty: 5, unitPrice: 15900 }];

test('every segment but B2S needs an Opportunity ID; B2S never carries one; QT date and credit term are required', () => {
  assert.throws(() => validate(qt), /Opportunity ID/);
  assert.equal(validate({ ...qt, opportunityId: 'crm-opp-2026-00001' }).r.opportunityId, 'CRM-OPP-2026-00001');
  assert.throws(() => validate({ ...qt, segment: 'B2E', items: svc }), /Opportunity ID/);
  assert.throws(() => validate({ ...qt, segment: 'B2E', items: svc, opportunityId: 'nope' }), /รูปแบบ/);
  assert.equal(validate({ ...qt, segment: 'B2S', items: svc, opportunityId: 'CRM-OPP-2026-00001' }).r.opportunityId, '');
  assert.throws(() => validate({ ...qt, segment: 'Others', items: svc }), /Opportunity ID/);
  assert.throws(() => validate({ ...qt, segment: 'B2C', items: svc }), /Opportunity ID/);
  assert.ok(validate({ ...qt, segment: 'B2C', items: svc, opportunityId: 'CRM-OPP-2026-00002' }));
  assert.throws(() => validate({ ...qt, segment: 'B2C', items: [{ packageId: 'SPD-03-36', students: 10 }], opportunityId: 'CRM-OPP-2026-00002' }), /B2C/);
  const ok = { ...qt, opportunityId: 'CRM-OPP-2026-00001' };
  assert.throws(() => validate({ ...ok, wantedQtDate: '' }), /วันที่ต้องการให้ลงใน QT/);
  assert.throws(() => validate({ ...ok, creditTermDays: '' }), /เครดิตเทอม/);
  assert.throws(() => validate({ ...ok, whtRate: '' }), /หัก ณ ที่จ่าย/);
  assert.throws(() => validate({ ...ok, whtRate: '7' }), /หัก ณ ที่จ่าย/);
  assert.equal(validate({ ...ok, whtRate: '0' }).r.whtRate, '0');
});

test('PEAK client code is any PEAK code; a failed tax check digit is flagged, not blocked', () => {
  const o = { ...qt, opportunityId: 'CRM-OPP-2026-00001' };
  assert.equal(validate({ ...o, clientCode: 'c00123' }).r.clientCode, 'C00123');
  assert.equal(validate({ ...o, clientCode: 'cb00458' }).r.clientCode, 'CB00458');
  assert.throws(() => validate({ ...o, clientCode: 'C 12/3' }), /รหัสลูกค้า/);
  assert.match(validate({ ...o, taxId: '0105555555555' }).r.note, /ตรวจเลขภาษี/);
  // tax ID is required in every segment, even with a client code
  for (const segment of ['B2B', 'B2E', 'B2S', 'Others']) {
    assert.throws(() => validate({ ...o, segment, taxId: '', clientCode: 'C01988' }), /13 หลัก/);
  }
});

test('INV requests accept an optional, well-formed Opportunity ID', () => {
  const base = { poNeeded: 'no', financeContact: 'A', financeEmail: 'a@b.co', financePhone: '0812345678', whtRate: '3', qtNo: 'QO-1', company: 'Co', taxId: '0105555555554', evidenceType: 'PO จากลูกค้า', file: { name: 'qt.pdf', type: 'application/pdf', data: 'JVBERi0=' }, invoices: [{ ...L, amountPreVat: 100 }] };
  assert.equal(inv.validate(base).r.opportunityId, '');
  assert.throws(() => inv.validate({ ...base, opportunityId: 'x' }), /รูปแบบ/);
  assert.equal(inv.validate({ ...base, opportunityId: 'CRM-OPP-2026-00001,crm-opp-2026-00002' }).r.opportunityId, 'CRM-OPP-2026-00001, CRM-OPP-2026-00002');
  assert.throws(() => inv.validate({ ...base, opportunityId: 'CRM-OPP-2026-00001, CRM-LEAD-2026-00002' }), /convert/);
});

test('contact lookup splits PEAK contacts into this branch and the others', () => {
  const { split } = require('../api/contacts')._test;
  const all = [{ code: 'CA00101', branch: '00000' }, { code: 'CA00103', branch: '00002' }];
  assert.deepEqual(split(all, '00000').matches.map((x) => x.code), ['CA00101']);
  assert.deepEqual(split(all, '00000').otherBranches.map((x) => x.code), ['CA00103']);
  assert.equal(split(all, '').matches.length, 2, 'no branch = every branch');
  assert.equal(split(all, '00009').otherBranches.length, 2);
});


test('several Opportunity IDs on one document', () => {
  const crm = require('../lib/core/crm');
  assert.equal(crm.normaliseOppId('crm-opp-2026-00001 , CRM-OPP-2026-00002\nhttps://crm/app/opportunity/CRM-OPP-2026-00001'), 'CRM-OPP-2026-00001, CRM-OPP-2026-00002');
  assert.deepEqual(crm.oppList(''), []);
  assert.equal(validate({ ...qt, opportunityId: 'CRM-OPP-2026-00001, CRM-LEAD-2026-00009' }).r.opportunityId, 'CRM-OPP-2026-00001, CRM-LEAD-2026-00009');
  assert.throws(() => validate({ ...qt, opportunityId: Array.from({ length: 6 }, (_, i) => `CRM-OPP-2026-0000${i + 1}`).join(',') }), /ไม่เกิน 5/);
});
