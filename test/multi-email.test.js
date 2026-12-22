// Customer email fields accept several addresses (comma / semicolon / space / new line), stored as "a, b".
const test = require('node:test');
const assert = require('node:assert');
const { validate } = require('../api/requests.js')._test;
const inv = require('../api/invoice-requests.js')._test;
const { toPeak } = require('../lib/newcontact');

const qt = { segment: 'B2B', dealType: 'Retention', company: 'Co', taxId: '0105555555554', docLang: 'TH', wantedQtDate: '2026-11-15', creditTermDays: 30, whtRate: '3', opportunityId: 'CRM-OPP-2026-00001', items: [{ packageId: 'SPD-03-36', students: 10 }] };
const L = { students: 5, wantedIssueDate: '2026-11-20', creditTermDays: 30, originalDoc: 'unknown' };
const iv = { poNeeded: 'no', financeContact: 'A', financePhone: '0812345678', whtRate: '3', qtNo: 'QO-1', company: 'Co', taxId: '0105555555554', evidenceType: 'PO จากลูกค้า', file: { name: 'qt.pdf', type: 'application/pdf', data: 'JVBERi0=' }, invoices: [{ ...L, amountPreVat: 100 }] };

test('QT request: one email is stored unchanged', () => {
  assert.equal(validate({ ...qt, customerEmail: ' a@b.co ' }).r.customerEmail, 'a@b.co');
});

test('QT request: several emails are accepted, cleaned and de-duplicated', () => {
  assert.equal(validate({ ...qt, customerEmail: 'a@b.co,c@d.co' }).r.customerEmail, 'a@b.co, c@d.co');
  assert.equal(validate({ ...qt, customerEmail: 'a@b.co; c@d.co\nA@B.co  e@f.co' }).r.customerEmail, 'a@b.co, c@d.co, e@f.co');
});

test('QT request: a bad address, an empty list or more than 5 is refused', () => {
  assert.throws(() => validate({ ...qt, customerEmail: 'a@b.co, not-an-email' }), /อีเมลลูกค้า/);
  assert.throws(() => validate({ ...qt, customerEmail: ' , ; ' }), /อีเมลลูกค้า/);
  assert.throws(() => validate({ ...qt, customerEmail: [1, 2, 3, 4, 5, 6].map((n) => `u${n}@x.co`).join(',') }), /อีเมลลูกค้า/);
  assert.ok(validate({ ...qt, customerEmail: [1, 2, 3, 4, 5].map((n) => `u${n}@x.co`).join(',') }));
});

test('INV request: finance email takes several addresses too', () => {
  assert.equal(inv.validate({ ...iv, financeEmail: 'fin@co.th, ap@co.th' }).r.financeEmail, 'fin@co.th, ap@co.th');
  assert.throws(() => inv.validate({ ...iv, financeEmail: 'fin@co.th, ap@' }), /อีเมลฝ่ายการเงิน/);
});

test('new PEAK contact gets only the first address (PEAK has one email field)', () => {
  const p = toPeak({ type: 2 }, { company: 'บริษัท ทดสอบ จำกัด', taxId: '0105555555554', customerEmail: 'a@b.co, c@d.co' });
  assert.equal(p.email, 'a@b.co');
  assert.equal(p.contactEmail, 'a@b.co');
});

// Sales feedback (P3): say why a list is refused, so "too many" is not mistaken for "malformed".
test('refusal says too many addresses, or which address is malformed', () => {
  const six = [1, 2, 3, 4, 5, 6].map((n) => `u${n}@x.co`).join(';');
  assert.throws(() => validate({ ...qt, customerEmail: six }), /ไม่เกิน 5 อีเมล \(ตอนนี้ 6\)/);
  assert.throws(() => validate({ ...qt, customerEmail: 'a@b.co, nope' }), /อีเมลไม่ถูกต้อง: nope/);
  assert.throws(() => inv.validate({ ...iv, financeEmail: six }), /ไม่เกิน 5 อีเมล/);
  // duplicates do not count towards the limit
  assert.ok(validate({ ...qt, customerEmail: 'a@b.co;A@B.co;a@b.co;c@d.co;e@f.co;g@h.co;i@j.co' }));
});

// The pages carry a copy of the rules (no shared bundle): keep it in step with lib/emails.js.
test('page helpers clean and check lists like the server', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  const lib = require('../lib/emails');
  for (const page of ['request.html', 'ar.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', page), 'utf8');
    const code = src.split('\n').filter((l) => /^const (normEmails|emailsWhy|emailsOk|emailsMsg) = /.test(l)).join('\n');
    const ctx = {}; vm.runInNewContext(code + ';this.f={normEmails,emailsWhy,emailsOk,emailsMsg}', ctx);
    for (const v of ['a@b.co', 'a@b.co;c@d.co', ' a@b.co, A@B.co ', 'a@b.co, nope', '', [1, 2, 3, 4, 5, 6].map((n) => `u${n}@x.co`).join(' ')]) {
      assert.equal(ctx.f.normEmails(v), lib.normEmails(v), `${page} normEmails ${v}`);
      assert.equal(ctx.f.emailsOk(v), lib.emailsOk(lib.normEmails(v)), `${page} emailsOk ${v}`);
      assert.equal(ctx.f.emailsWhy(v), lib.emailsWhy(v), `${page} emailsWhy ${v}`);
    }
  }
});
