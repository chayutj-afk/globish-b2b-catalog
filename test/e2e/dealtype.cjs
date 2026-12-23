// B2B deal type (REQ v3) through the running app: PEAK history pull (fake PEAK), QT preview, H2 recompute (S6),
// void recompute, Tax ID hygiene on AR (S5) and the monthly drill-down export (S7).
// Fresh server first:  test/e2e/start.sh && node test/e2e/dealtype.cjs   (pg: start-pg.sh, E2E_DB=pg)
const { call, ok, db, peak, setPeak, hook, done, T: T9 } = require('./lib.cjs');
const BEE = 'bee@globish.co.th', ACCT = 'acct@globish.co.th', ADMIN = 'admin@globish.co.th', BENZ = 'benz@globish.co.th';
const KEY = 'e2e-revenue-export-key-0123456789';
const T = '0105540000033'; // seed: B2B INVs 01/05/2025, 05/09/2026, 20/10/2026, 02/11/2026 and one B2C INV 09/08/2026
const X = '0105569000019'; // a tax ID only the PEAK history pull brings in
const dbp = (action, o = {}) => call(ADMIN, 'PATCH', '/api/users', { action, ...o });
const ar = (no) => db().Invoices.find((r) => r.ivNo === no);
const pv = (tax, seg = 'B2B', who = BEE) => call(who, 'GET', `/api/requests?view=dealtype&taxId=${tax}&segment=${seg}`);
const exp = (month, hdr) => call(null, 'GET', '/api/invoice-requests?view=revenue&month=' + month, null, hdr);

(async () => {
  let s, j;
  console.log('── D1. QT form preview (read only)');
  [s, j] = await pv(T); ok(s === 200 && j.applies && j.dealType === 'Recurring/Expansion' && j.basis === 'within-2y' && j.priorIssueDate === '02/11/2026' && !j.priorIvNo, 'known tax ID → Recurring/Expansion, date of its latest INV; Sales do not get the INV number ' + JSON.stringify(j));
  [s, j] = await pv(T, 'B2B', ACCT); ok(s === 200 && j.priorIvNo === 'IV-20261100001', 'accounting gets the prior INV number ' + JSON.stringify(j));
  [s, j] = await pv(X); ok(s === 200 && j.dealType === 'New Logo' && j.basis === 'new-taxid', 'unknown tax ID → New Logo ' + JSON.stringify(j));
  [s, j] = await pv('12345'); ok(s === 400, 'tax ID not 13 digits → 400 ' + s);
  [s, j] = await pv(T, 'B2C'); ok(s === 200 && j.applies === false && !j.dealType, 'B2C is not computed ' + JSON.stringify(j));
  [s, j] = await pv(T, 'B2S'); ok(s === 200 && j.applies === true && j.dealType === 'Recurring/Expansion' && j.basis === 'within-2y', 'B2S is computed by the same rule ' + JSON.stringify(j));
  for (const seg of ['B2E', 'MaoMao', 'Others']) { [s, j] = await pv(T, seg); ok(s === 200 && j.applies === false && !j.dealType, seg + ' is not computed'); }
  [s] = await call(null, 'GET', `/api/requests?view=dealtype&taxId=${T}&segment=B2B`); ok(s === 401, 'no session → 401 ' + s);

  console.log('── D2. monthly export (S7): access');
  [s] = await exp('2026-09'); ok(s === 401, 'no key, no session → 401 ' + s);
  [s] = await exp('2026-09', { 'x-export-key': KEY.slice(0, -1) + 'x' }); ok(s === 401, 'wrong key → 401 ' + s);
  [s] = await call(BEE, 'GET', '/api/invoice-requests?view=revenue&month=2026-09'); ok(s === 403, 'sales → 403 ' + s);
  [s, j] = await exp('2026-9', { 'x-export-key': KEY }); ok(s === 400, 'bad month → 400 ' + s);
  [s, j] = await exp('2026-09', { 'x-export-key': KEY });
  const r9 = (j.rows || []).find((r) => r.ivNo === 'IV-20260900005');
  ok(s === 200 && r9 && r9.countsInKPI === false && r9.reason === 'no-computed-dealtype' && j.totals.counted === 0, 'before the recompute the row is listed but not counted: ' + JSON.stringify(r9 && [r9.reason, j.totals]));

  console.log('── D3. H2 recompute (S6): owner only, dry run first');
  const before = JSON.stringify(db().Invoices);
  [s, j] = await call(ACCT, 'PATCH', '/api/users', { action: 'db_dealtype_recompute' }); ok(s === 403, 'accounting cannot recompute ' + s);
  [s, j] = await dbp('db_dealtype_recompute', { from: '2026-13-01' }); ok(s === 400, 'bad date → 400 ' + s);
  [s, j] = await dbp('db_dealtype_recompute'); ok(s === 200 && j.recompute.dryRun === true && j.recompute.changed === 3 && JSON.stringify(db().Invoices) === before, 'dry run by default: 3 changes listed, nothing written ' + JSON.stringify(j.recompute && j.recompute.changed));
  [s, j] = await dbp('db_dealtype_recompute', { dryRun: false }); ok(s === 200 && j.recompute.changed === 3 && j.recompute.withoutComputed === 0, 'real run: 0 B2B H2 rows without a computed type ' + JSON.stringify(j.recompute && [j.recompute.changed, j.recompute.withoutComputed]));
  const want = { 'IV-20260900005': 'IV-20260800009', 'IV-20261000030': 'IV-20260900005', 'IV-20261100001': 'IV-20261000030' };
  for (const [no, prior] of Object.entries(want)) { const r = ar(no); ok(r.dealType === 'Recurring/Expansion' && r.dealTypeBasis === 'within-2y' && r.priorIvNo === prior && r.dealKey && r.dealTypeAt, `${no} → Recurring/Expansion, prior ${prior} (a B2C INV counts as history) · ${r.priorIvNo}`); }
  ok(!ar('IV-20250500001').dealTypeBasis, 'a 2025 row outside the range is not touched');
  ok(!ar('IV-20260800009').dealTypeBasis && !ar('IV-20260800009').dealType, 'the B2C row is not touched');
  ok(db().SyncLog.some((l) => l.source === 'dealtype' && l.event === 'recompute'), 'the real run is logged');
  [s, j] = await dbp('db_dealtype_recompute', { dryRun: false }); ok(s === 200 && j.recompute.changed === 0, 'a second run changes nothing ' + (j.recompute && j.recompute.changed));

  console.log('── D4. cancelled in the AR book → the next deal of the customer moves on');
  [s, j] = await call(ACCT, 'PATCH', '/api/invoice-requests', { action: 'ar_update', ivNo: 'IV-20260900005', docStatus: 'Cancelled' });
  ok(s === 200 && ar('IV-20261000030').priorIvNo === 'IV-20260800009', 'IV-20261000030 prior → IV-20260800009 after the cancel ' + (j.error || ar('IV-20261000030').priorIvNo));
  [s, j] = await exp('2026-09', { 'x-export-key': KEY }); const c9 = (j.rows || []).find((r) => r.ivNo === 'IV-20260900005');
  ok(s === 200 && c9 && c9.reason === 'void' && !c9.countsInKPI, 'the cancelled INV is listed with reason void');
  [s, j] = await call(ACCT, 'GET', '/api/invoice-requests?view=revenue&month=2026-10');
  const t10 = j.totals || {}; ok(s === 200 && t10.counted === 1 && t10.recurringExpansion === 20000 && t10.newLogo === 0 && t10.net === t10.newLogo + t10.recurringExpansion, 'accounting reads October: totals = the rows ' + JSON.stringify(t10));
  ok((j.rows || []).every((r) => !r.taxId || /^0\d{12}$/.test(r.taxId)), 'only company tax IDs are shown');
  const R6 = ['dealType', 'dealTypeBasis', 'priorIvNo', 'priorIssueDate', 'dealKey', 'taxId', 'peakIvId', 'preVat', 'taxIdMissing', 'contactCode', 'invoiceDealType', 'notes'];
  ok((j.rows || []).length > 0 && j.rows.every((r) => R6.every((k) => k in r)), 'R6: every export row carries the trace fields');
  const cs = (j.rows || []).filter((r) => r.countsInKPI).reduce((t, r) => t + r.amount, 0);
  ok(Math.round(cs * 100) === Math.round(t10.net * 100) && t10.byInvoice && Math.round((t10.byInvoice.newLogo + t10.byInvoice.recurringExpansion) * 100) === Math.round(t10.net * 100), 'R6: counted rows add up to the KPI (per deal and per INV) ' + cs);

  console.log('── D5. PEAK history pull (S1), owner only, fake PEAK');
  setPeak((p) => {
    p.contacts.push({ id: 'cX9', code: 'CX9', name: 'ลูกค้า X', taxNumber: X, branchCode: '00000', type: 2 });
    for (let i = 1; i <= 12; i++) p.invoices.push({ id: 'hX' + i, code: 'IV-202503' + String(i).padStart(5, '0'), status: 'Approve', isVoid: 0, contactCode: i === 1 ? 'CX9' : 'CB' + i, issuedDate: '202503' + String(i + 9).padStart(2, '0'), preTaxAmount: 1000 * i, netAmount: 1070 * i, products: [] });
  });
  [s, j] = await call(ACCT, 'PATCH', '/api/users', { action: 'db_peak_history', from: '2025-03-01', to: '2025-03-31' }); ok(s === 403, 'accounting cannot pull ' + s);
  [s, j] = await dbp('db_peak_history', { from: '2024-06-01', to: '2024-06-30' }); ok(s >= 400 && s < 500, 'before 2024-07-01 refused ' + s);
  [s, j] = await dbp('db_peak_history', { from: '2025-03-01', to: '2025-04-30' }); ok(s >= 400 && s < 500, 'more than 31 days refused ' + s);
  [s, j] = await dbp('db_peak_history', { from: '2025-03-01', to: '2025-03-31', dryRun: true }); ok(s === 200 && j.history.read.inv === 12 && j.history.toRead.documents === 12 && !(db().PeakHistory || []).length, 'dry run lists 12 INVs, writes nothing ' + JSON.stringify(j.history && j.history.read));
  ok(j.history.peakCalls <= 3 && /dry run/.test(j.history.quotaNote) && j.history.truncated === false, 'dry run reads the lists only and tells what a real run needs ' + JSON.stringify([j.history.peakCalls, j.history.quotaNote]));
  [s, j] = await dbp('db_peak_history', { from: '2025-03-01', to: '2025-03-31' });
  const h1 = (db().PeakHistory || []).find((h) => h.peakIvId === 'hX1');
  ok(s === 200 && j.history.added === 12 && h1 && h1.taxId === X && h1.taxIdFrom === 'contact' && h1.issueDate === '10/03/2025', 'pull: 12 rows, tax ID from the PEAK contact ' + JSON.stringify(j.history && [j.history.added, j.history.contactReads]));
  const m3 = (j.history.months || []).find((m) => m.month === '2025-03'); ok(m3 && m3.inv === 12 && m3.invPreVat === 78000, 'month summary = PEAK (12 INVs, 78,000) ' + JSON.stringify(m3));
  [s, j] = await pv(X); ok(j.dealType === 'Recurring/Expansion' && j.priorIssueDate === '10/03/2025', 'the pulled INV is history for the preview ' + JSON.stringify(j));
  [s, j] = await dbp('db_peak_history', { from: '2025-03-01', to: '2025-03-31' }); ok(s === 200 && j.history.added === 0 && j.history.toRead.documents === 0 && j.history.peakCalls <= 3 && db().PeakHistory.length === 12, 'pulling again adds nothing and reads no document again');
  setPeak((p) => { p.creditNotes.push({ id: 'cnX1', code: 'CN-20250400001', status: 'Approve', invoiceId: 'hX1', invoiceCode: 'IV-20250300001', contactCode: 'CX9', issuedDate: '20250315', preTaxAmount: 1000, netAmount: 1070 }); });
  [s, j] = await dbp('db_peak_history', { from: '2025-03-01', to: '2025-03-31' }); { const c = (db().PeakHistory || []).find((h) => h.peakCnId === 'cnX1') || {}; ok(s === 200 && j.history.read.cn === 1 && c.peakIvId === 'hX1' && c.status === 'Approve' && Number(c.preVat) === 1000 && c.issueDate === '15/03/2025', 'a credit note is pulled, with the INV it credits ' + JSON.stringify(c)); }
  [s, j] = await pv(X); ok(j.dealType === 'New Logo' && j.basis === 'new-taxid', 'its only INV fully credited → New Logo ' + JSON.stringify(j));
  setPeak((p) => { p.creditNotes[0].status = 'Voided'; p.invoices.find((x) => x.id === 'hX1').status = 'Voided'; p.invoices.find((x) => x.id === 'hX1').isVoid = 1; });
  [s, j] = await dbp('db_peak_history', { from: '2025-03-01', to: '2025-03-31' });
  ok(j.history.updated === 2 && ['cnX1', 'hX1'].every((id) => db().PeakHistory.some((h) => (h.kind === 'CN' ? h.peakCnId : h.peakIvId) === id && h.status === 'Voided')), 'both voids found though PEAK lists neither ' + JSON.stringify([j.history.read, j.history.updated]));
  [s, j] = await pv(X); ok(j.dealType === 'New Logo', 'credit note voided but INV voided too → still New Logo ' + JSON.stringify(j));
  [s, j] = await dbp('db_history_coverage'); ok(s === 200 && j.coverage && Array.isArray(j.coverage.gaps), 'coverage report: H2 tax IDs without 2 years of history ' + JSON.stringify(j.coverage && j.coverage.h2RowsWithoutFullHistory));

  console.log('── D6. QT form: new labels accepted, B2B type set by the server');
  let n = 1;
  const qt = (o) => ({ customerType: 'G012-00002', dealType: 'New Logo', company: 'บริษัท ทดสอบ จำกัด', taxId: T, branch: '00000', docLang: 'TH', wantedQtDate: '2026-12-28', creditTermDays: 30, opportunityId: 'CRM-OPP-2026-00777', whtRate: '3', customerEmail: 'buyer@example.com', clientCode: 'C14888', items: [{ kind: 'keyhs', keyHS: 'Private Class-36-6-Asian, European and Native/36-6-HERO-0-0-0-0-0-0-0-0-0-0-0-0-0', name: 'Private 36', qty: (n++), unitPrice: 14500 }], ...o });
  [s, j] = await call(BEE, 'POST', '/api/requests', qt({ dealType: 'Recurring/Expansion' })); const q1 = j.requestId;
  ok(s === 200 && db().Requests.find((r) => r.requestId === q1).dealType === 'Recurring/Expansion', 'B2B QT with the new label accepted ' + (j.error || ''));
  [s, j] = await call(BEE, 'POST', '/api/requests', qt({ dealType: 'New Logo' })); const q2 = j.requestId;
  ok(s === 200 && db().Requests.find((r) => r.requestId === q2).dealType === 'Recurring/Expansion', 'Sales picks New Logo for a known customer → the server keeps Recurring/Expansion ' + (j.error || ''));
  const svc = (o) => qt({ items: [{ kind: 'service', code: '5136', name: 'Private 1:1 30 hrs', qty: (n++), unitPrice: 9000 }], ...o });
  [s, j] = await call(ADMIN, 'GET', '/api/services?type=G012-00003'); const b2sSvc = ((j.groups || []).flatMap((g) => g.services)[0] || {}).code;
  [s, j] = await call(ADMIN, 'POST', '/api/requests', qt({ items: [{ kind: 'service', code: b2sSvc, qty: 1, unitPrice: 9000 }], customerType: 'G012-00003', opportunityId: '', dealType: 'New Logo' })); const qs = db().Requests.find((r) => r.requestId === j.requestId);
  ok(s === 200 && qs && qs.segment === 'B2S' && qs.dealType === 'Recurring/Expansion', 'B2S QT: the server sets the deal type ' + (j.error || JSON.stringify(qs && [qs.segment, qs.dealType])));
  [s, j] = await call(ADMIN, 'POST', '/api/requests', svc({ customerType: 'G012-00001', dealType: '' })); const qc = db().Requests.find((r) => r.requestId === j.requestId);
  ok(s === 200 && qc && qc.segment === 'B2C' && !qc.dealType, 'B2C QT: no deal type is computed ' + (j.error || JSON.stringify(qc && [qc.segment, qc.dealType])));
  [s, j] = await call(BEE, 'POST', '/api/requests', qt({ dealType: '' })); ok(s === 200, 'blank deal type accepted (the server sets it) ' + (j.error || ''));
  [s, j] = await call(BEE, 'POST', '/api/requests', qt({ dealType: 'Retention' })); ok(s === 200, 'the old Retention label is still accepted ' + (j.error || ''));
  [s, j] = await call(BEE, 'POST', '/api/requests', qt({ dealType: 'Upsell' })); ok(s === 400, 'an unknown label refused ' + s);

  console.log('── D7. AR page: Tax ID hygiene (S5)');
  const row = ar('IV-20261100001'); const tax0 = row.taxId;
  [s, j] = await call(ACCT, 'PATCH', '/api/invoice-requests', { action: 'ar_update', ivNo: 'IV-20261000030', note: 'x' });
  [s, j] = await call(ACCT, 'GET', '/api/invoice-requests?view=ar');
  ok(s === 200 && typeof j.taxFix === 'number', 'AR list carries the Tax ID fix count ' + j.taxFix);
  const lr = (j.rows || j.invoices || []).find((r) => r.ivNo === 'IV-20261100001');
  ok(lr && lr.dealType === 'Recurring/Expansion' && lr.dealTypeBasis === 'within-2y' && lr.priorIvNo && !lr.taxIdIssue, 'AR row carries the deal type fields, tax ID fine ' + JSON.stringify(lr && [lr.dealType, lr.taxIdIssue, tax0]));
  const list = j.rows || j.invoices || [];
  ok(list.every((r) => typeof r.taxIdMissing === 'boolean') && lr.taxIdMissing === false, 'R1: every AR row carries taxIdMissing');
  const blank = list.filter((r) => !/^\d{13}$/.test(String(r.taxId || '').replace(/\D/g, '')));
  ok(blank.every((r) => r.taxIdMissing === true), 'R1: AR rows with no tax ID and no flag = 0 (of ' + blank.length + ')');
  ok(list.filter((r) => r.taxIdIssue === 'blank').every((r) => r.taxIdMissing), 'R1: taxIdIssue blank ⇒ taxIdMissing');
  [s, j] = await dbp('db_history_coverage');
  ok(s === 200 && j.coverage && j.coverage.taxIdMissing && j.coverage.taxIdMissing.withoutFlag === 0, 'R1: coverage reports H2 blank tax IDs, none without the flag ' + JSON.stringify(j.coverage && j.coverage.taxIdMissing && [j.coverage.taxIdMissing.rows, j.coverage.taxIdMissing.withoutFlag]));

  console.log('── D8. a CN on an old INV flips an INV of a closed month: KPI moves, one log entry per INV, listed in the export');
  // PEAK's copies of the two earlier INVs of T, then their full credit notes (issued in December).
  setPeak((p) => { p.invoices.push({ id: 'hT5', code: 'IV-20250500001', status: 'Approve', isVoid: 0, contactCode: 'CX9', issuedDate: '20250501', taxNumber: T, preTaxAmount: 15000, netAmount: 16050, products: [] },
    { id: 'hT8', code: 'IV-20260800009', status: 'Approve', isVoid: 0, contactCode: 'CX9', issuedDate: '20260809', taxNumber: T, preTaxAmount: 14859.81, netAmount: 15900, products: [] }); });
  for (const [from, to] of [['2025-05-01', '2025-05-31'], ['2026-08-01', '2026-08-31']]) { [s, j] = await dbp('db_peak_history', { from, to }); ok(s === 200 && j.history.added === 1, `history ${from.slice(0, 7)} pulled ` + (j.error || '')); }
  const X8 = { 'x-export-key': KEY }, logs = () => db().DealTypeLog || [];
  const [, oct0] = await exp('2026-10', X8); const n0 = logs().length;
  ok(ar('IV-20261000030').dealType === 'Recurring/Expansion' && oct0.totals.recurringExpansion === 20000 && oct0.typeChanges.length === 0, 'before: October Recurring/Expansion 20,000, no change listed ' + JSON.stringify([oct0.totals, oct0.typeChanges]));
  const cnT = (id, iv, no, amt) => setPeak((p) => { p.creditNotes.push({ id, code: 'CN-' + id, status: 'Approve', invoiceId: iv, invoiceCode: no, contactCode: 'CX9', issuedDate: '20261215', preTaxAmount: amt, netAmount: amt * 1.07 }); });
  const dec = () => dbp('db_peak_history', { from: '2026-12-01', to: '2026-12-31' });
  cnT('cnT5', 'hT5', 'IV-20250500001', 15000); [s, j] = await dec();
  ok(s === 200 && logs().length === n0 && ar('IV-20261000030').dealType === 'Recurring/Expansion', 'CN on the 2025 INV: the August one still counts, no change, no log ' + (j.error || ''));
  cnT('cnT8', 'hT8', 'IV-20260800009', 14859.81); [s, j] = await dec();
  const lg = logs().slice(n0).sort((a, b) => (a.ivNo < b.ivNo ? 1 : -1)); // October, then the September INV cancelled in D4
  ok(s === 200 && ar('IV-20261000030').dealType === 'New Logo' && lg.length === 2 && lg[1].ivNo === 'IV-20260900005' && lg[0].ivNo === 'IV-20261000030' && lg[0].previousDealType === 'Recurring/Expansion' && lg[0].dealType === 'New Logo' && lg[0].reason === 'cn:cnT8' && lg[0].trigger === 'history_pull' && lg[0].dealTypeChangedAt, 'CN on the August INV: October INV → New Logo, one log entry for it and one for the cancelled September INV ' + JSON.stringify(lg));
  const [, oct1] = await exp('2026-10', X8); const tc = oct1.typeChanges || [];
  ok(oct1.totals.newLogo === 20000 && oct1.totals.recurringExpansion === 0 && oct1.totals.net === oct0.totals.net, 'October KPI: 20,000 moved to New Logo, net the same ' + JSON.stringify(oct1.totals));
  ok(tc.length === 1 && tc[0].ivNo === 'IV-20261000030' && tc[0].dealTypeBefore === 'Recurring/Expansion' && tc[0].dealType === 'New Logo' && tc[0].changes[0].reason === 'cn:cnT8' && oct1.totals.movedAfterMonthEnd.newLogo === 20000, 'the export lists it ' + JSON.stringify(tc));
  const [, sep1] = await exp('2026-09', X8);
  ok(sep1.typeChanges.length === 1 && sep1.typeChanges[0].countsInKPI === false && sep1.totals.movedAfterMonthEnd.lines === 0 && sep1.totals.net === 0, 'the cancelled September INV is listed but moves no KPI ' + JSON.stringify(sep1.typeChanges.map((c) => [c.ivNo, c.countsInKPI])));
  if (process.env.SAMPLE_OUT) require('fs').writeFileSync(process.env.SAMPLE_OUT, JSON.stringify(oct1, null, 2) + '\n');
  [s, j] = await dec(); [s, j] = await dbp('db_dealtype_recompute', { dryRun: false });
  ok(s === 200 && j.recompute.changed === 0 && logs().length === n0 + 2, 'pulled and recomputed again: nothing changes, no second entry ' + JSON.stringify(j.recompute && [j.recompute.changed, logs().length - n0]));

  console.log('── D9. the Invoices row with every cell blank (seed) is skipped');
  [s, j] = await call(ACCT, 'GET', '/api/invoice-requests?view=ar'); const all = j.rows || j.invoices || [];
  ok(s === 200 && all.length > 0 && all.every((r) => r.ivNo), 'AR list: 200, no blank row');
  for (const m of ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']) { [s, j] = await exp(m, X8); ok(s === 200 && j.rows.every((r) => r.ivNo), 'export ' + m + ': 200, no blank row'); }
  [s, j] = await dbp('db_history_coverage'); ok(s === 200, 'coverage report 200 ' + s);
  ok(!db().SyncLog.some((l) => l.event === 'refresh_failed'), 'no failed deal type run in the log');

  console.log('── D10. an INV cancelled through an edit request, or issued again under its number: the next deal follows at once');
  const NL = 'New Logo', RE = 'Recurring/Expansion', TV = '0105500000999', fs = require('fs'), F = '/tmp/sales-desk-e2e/db.json';
  const V = (id, date, amt) => ({ ivNo: 'IV-2026' + id, peakIvId: 'v' + id, issueDate: date, segment: 'B2B', docStatus: 'Active', preVat: amt, taxId: TV, clientCode: 'CV', company: 'ลูกค้า V', qtNo: 'QO-V' + id, creditTermDays: 30, whtRate: '0', source: 'app' });
  const v1 = V('0800101', '05/08/2026', 10000), v2 = V('1000102', '05/10/2026', 20000), v9 = V('1100900', '20/11/2026', 10000);
  const pk = (r, o = {}) => ({ id: r.peakIvId, code: r.ivNo, status: 'Approve', isVoid: 0, contactCode: 'CV', issuedDate: r.issueDate.split('/').reverse().join(''), preTaxAmount: r.preVat, netAmount: r.preVat * 1.07, remainAmount: r.preVat * 1.07, products: [], ...o });
  const setV = async (edit) => {
    db(); const x = JSON.parse(fs.readFileSync(F, 'utf8')); const enc = (t, r) => T9[t].map((c) => String(r[c] ?? '')); const isV = (no) => [v1, v2, v9].some((r) => r.ivNo === no);
    x.Invoices = x.Invoices.filter((r) => !isV(String(r[T9.Invoices.indexOf('ivNo')] || '').replace(/^'/, ''))).concat([v1, v2, v9].map((r) => enc('Invoices', r)));
    x.EditRequests = (x.EditRequests || []).concat([enc('EditRequests', { editId: edit, createdAt: '20/12/2026 10:00', requestedBy: BEE, salesName: 'Bee', docType: 'INV', docNo: v1.ivNo, company: 'ลูกค้า V', reason: 'x', status: 'new' })]);
    fs.writeFileSync(F, JSON.stringify(x));
    setPeak((p) => { p.invoices = p.invoices.filter((d) => !/^v\d/.test(d.id)).concat([v1, v2, v9].map((r) => pk(r))); if (!p.contacts.some((c) => c.code === 'CV')) p.contacts.push({ id: 'cV', code: 'CV', name: 'ลูกค้า V', taxNumber: TV, branchCode: '00000' }); });
    await dbp('db_dealtype_recompute', { dryRun: false });
  };
  const kill = () => setPeak((p) => Object.assign(p.invoices.find((d) => d.id === v1.peakIvId), { status: 'Voided', isVoid: 1 }));
  const voidHook = () => hook('invoice', { PeakInvoices: { invoices: [peak().invoices.find((d) => d.id === v1.peakIvId)] }, eventType: 'Void' });
  const mine = (from) => logs().slice(from).filter((l) => l.ivNo === v2.ivNo).map((l) => [l.previousDealType, l.dealType, l.reason, l.trigger].join(' | '));
  for (const [ed, how] of [['ED-DT1', { voidReissue: true }], ['ED-DT2', { replacedBy: v9.ivNo }]]) {
    await setV(ed); const n = logs().length, t0 = ar(v2.ivNo).dealType; kill();
    [s, j] = await call(ACCT, 'PATCH', '/api/invoice-requests', { action: 'edit_done', editId: ed, ...how });
    ok(s === 200 && t0 === RE && ar(v2.ivNo).dealType === NL && mine(n).join() === `${RE} | ${NL} | void:${v1.peakIvId} | void`, `${Object.keys(how)[0]}: ${t0} → ${ar(v2.ivNo).dealType} before the void webhook ` + JSON.stringify([j.error, mine(n)]));
    [s, j] = await voidHook(); ok(s === 200 && ar(v2.ivNo).dealType === NL && mine(n).length === 1, 'then the void webhook: still New Logo, no second log entry');
  }
  await setV('ED-DT3'); const n3 = logs().length; kill(); await voidHook(); const t3 = ar(v2.ivNo).dealType;
  setPeak((p) => { p.invoices.push(pk(v1, { id: 'v9990001' })); });
  [s, j] = await call(ACCT, 'PATCH', '/api/invoice-requests', { action: 'ar_refresh', ivNo: v1.ivNo });
  ok(s === 200 && t3 === NL && ar(v1.ivNo).docStatus === 'Active' && ar(v1.ivNo).peakIvId === 'v9990001' && ar(v2.ivNo).dealType === RE && mine(n3)[1] === `${NL} | ${RE} | prior-added:v9990001 | reissue`, `issued again, same number, date and amount, "update from PEAK": ${t3} → ${ar(v2.ivNo).dealType} ` + JSON.stringify([j.error, mine(n3)]));
  await call(ACCT, 'PATCH', '/api/invoice-requests', { action: 'ar_refresh', ivNo: v1.ivNo }); [s, j] = await dbp('db_dealtype_recompute', { dryRun: false });
  ok(mine(n3).length === 2 && j.recompute.changed === 0, 'pressed again and recomputed: nothing more changes ' + JSON.stringify([mine(n3).length, j.recompute.changed]));

  console.log('── D11. a pull that fails: the PEAK calls told (error, SyncLog) = the calls sent, and none is sent later');
  setPeak((p) => { p.creditNotes = p.creditNotes.concat(Array.from({ length: 250 }, (_, i) => ({ id: 'm' + i, code: 'CN-2025020' + i, status: 'Approve', isVoid: 0, contactCode: 'CV', issuedDate: '202502' + String(1 + (i % 28)).padStart(2, '0'), preTaxAmount: 100, netAmount: 107 }))); });
  const nH = db().PeakHistory.length;
  for (const [fault, re] of [['outside', /นอกช่วงวันที่/], ['429', /429/], ['short', /จาก \d+ ใบ/], ['shape', /ไม่ใช่รูปแบบที่รู้จัก/]]) {
    setPeak((p) => { p.listFault = fault; }); const c0 = peak().calls.length;
    [s, j] = await dbp('db_peak_history', { from: '2025-02-01', to: '2025-02-28' }); await new Promise((r) => setTimeout(r, 1500));
    const sent = peak().calls.length - c0, told = Number((/ไปแล้ว (\d+) ครั้ง/.exec(j.error) || [])[1]), l = db().SyncLog.filter((x) => x.event === 'history_pull_failed').pop();
    ok(s >= 400 && re.test(j.error) && told === sent && l && l.detail.includes(`PEAK ${sent} calls`) && db().PeakHistory.length === nH, `${fault}: ${s}, told ${told} = sent ${sent}, nothing stored · ${l && l.detail}`);
  }
  setPeak((p) => { p.listFault = ''; });

  console.log('── D12. a contact that does not answer, or a document without its amount: nothing is stored until PEAK is whole again');
  setPeak((p) => { p.contacts.push({ id: 'cN1', code: 'CNEW1', name: 'ลูกค้า N', taxNumber: '0105500000777', branchCode: '00000', type: 2 });
    p.invoices.push({ id: 'n1', code: 'IV-20250600001', status: 'Approve', isVoid: 0, contactCode: 'CNEW1', issuedDate: '20250610', preTaxAmount: 500, netAmount: 535, products: [] }, { id: 'n2', code: 'IV-20250600002', status: 'Approve', isVoid: 0, contactCode: 'CNEW1', issuedDate: '20250611', preTaxAmount: 700, netAmount: 749, products: [] }); });
  const june = (o = {}) => dbp('db_peak_history', { from: '2025-06-01', to: '2025-06-30', ...o }), covered = async () => (await dbp('db_history_coverage'))[1].coverage.pulled.includes('2025-06-01..2025-06-30');
  const lastRun = () => db().SyncLog.filter((l) => l.source === 'peakhistory').pop();
  setPeak((p) => { p.fail = 'GET /Contacts'; }); let c0 = peak().calls.length;
  [s, j] = await june(); let sent = peak().calls.length - c0;
  ok(s >= 400 && /อ่านผู้ติดต่อ CNEW1 ไม่ได้/.test(j.error) && db().PeakHistory.length === nH && lastRun().event === 'history_pull_failed' && lastRun().detail.endsWith(`PEAK ${sent} calls`) && !(await covered()), `contact down: ${s}, nothing stored, June not covered · ${lastRun().detail}`);
  setPeak((p) => { p.fail = ''; const d = p.invoices.find((x) => x.id === 'n2'); delete d.preTaxAmount; });
  [s, j] = await june(); ok(s >= 400 && /IV-20250600002 มาไม่ครบ/.test(j.error) && db().PeakHistory.length === nH && !(await covered()), `an INV without its pre-VAT: ${s} ${j.error}`);
  setPeak((p) => { p.invoices.find((x) => x.id === 'n2').preTaxAmount = 700; p.lag = 150; });
  const both = await Promise.all([june(), june()]);
  setPeak((p) => { p.lag = 0; });
  // (With E2E_DB=pg the local server answers one request at a time: then the second one finds nothing new.)
  const second = both.some((x) => x[0] === 409 && /กำลังทำงานอยู่/.test(x[1].error)) || (process.env.E2E_DB === 'pg' && both.some((x) => x[0] === 200 && x[1].history.added === 0));
  ok(both.some((x) => x[0] === 200 && x[1].history.added === 2) && second && db().PeakHistory.length === nH + 2 && (await covered()), 'whole again, asked twice at once: one stores 2 rows, the other none ' + JSON.stringify(both.map((x) => [x[0], x[1].error])));
  ok(db().PeakHistory.filter((h) => h.contactCode === 'CNEW1' && h.taxId === '0105500000777').length === 2 && !db().SyncLog.some((l) => l.event === 'history_running'), 'both with their tax ID, and no run left open in the log');
  ok(!db().SyncLog.some((l) => l.event === 'refresh_failed'), 'still no failed deal type run in the log');
  done();
})().catch((e) => { console.error('CRASH', e); ok(false, 'CRASH: ' + e.message); done(); process.exitCode = 1; });
