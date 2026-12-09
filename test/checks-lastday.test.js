'use strict';
const test = require('node:test'), assert = require('node:assert');
const { checks } = require('../lib/peak-check/checks');
const ar = require('../lib/documents/ar');
const P = (no, d, at) => ({ ivNo: no, issueDate: d, status: 'รอชำระ', preVat: '100', importedAt: at });
const B = (no, d) => ({ ivNo: no, issueDate: d, state: 'Outstanding', issueMs: ar.parseDate(d), preVatN: 100 });

test('an INV issued on the day the report was exported is not called missing', () => {
  const pi = [P('IV-20261100037', '26/11/2026', '26/11/2026 18:42'), P('IV-20261100001', '02/11/2026', '26/11/2026 18:42')];
  const c = checks([B('IV-20261100038', '26/11/2026'), B('IV-20261100020', '20/11/2026')], pi);
  assert.deepStrictEqual(c.bookOnly.map((r) => r.ivNo), ['IV-20261100020']);
  assert.strictEqual(c.bookTo, '25/11/2026');
});
test('a report uploaded on a later day is complete through its last day', () => {
  const pi = [P('IV-20261100037', '26/11/2026', '27/11/2026 09:00'), P('IV-20261100001', '02/11/2026', '27/11/2026 09:00')];
  const c = checks([B('IV-20261100038', '26/11/2026')], pi);
  assert.deepStrictEqual(c.bookOnly.map((r) => r.ivNo), ['IV-20261100038']);
});
test('an INV accounting checked as not in PEAK is not listed', () => {
  const pi = [P('IV-20261100037', '26/11/2026', '27/11/2026 09:00'), P('IV-20261100001', '02/11/2026', '27/11/2026 09:00')];
  const c = checks([B('IV-20261100020', '20/11/2026')], pi, [], new Set(['IV-20261100020']));
  assert.strictEqual(c.bookOnly.length, 0);
});
