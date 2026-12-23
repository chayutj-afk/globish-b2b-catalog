// Every way a request reaches the deal type step (lib/dealtype.js after()), for test/dealtype-after.test.js (in process)
// and test/e2e/dealtype-after.cjs (through the server). Made-up data: one B2B customer, V1 (05/08) then V2 (05/10), V9 a
// later INV; V2 is Recurring/Expansion only while V1 counts, V1 New Logo until the older V6 is in the book.
//   prep / ready: accounting in PEAK, before the request   go: the request   webhook: PEAK sends it, again if it must
//   log: its SyncLog event   chat: the message, null when that way sends none   saved(D): what must be stored
//   inv: the INV it is about, which a refresh_timeout / refresh_failed line has to name   types: deal types once the step has run
const { link } = require('../peakshape');
module.exports = ({ call, db, peak, setPeak, seedDb }) => {
  const ADMIN = 'admin@globish.co.th', ACCT = 'acct@globish.co.th', BEE = 'bee@globish.co.th', NL = 'New Logo', RE = 'Recurring/Expansion', TV = '0105500000999';
  const iv = (no, date, amt, o = {}) => ({ ivNo: 'IV-2026' + no, peakIvId: 'v' + no, issueDate: date, segment: 'B2B', docStatus: 'Active', preVat: amt, taxId: TV, clientCode: 'CV', company: 'ลูกค้า V', qtNo: 'QO-V' + no, creditTermDays: 30, whtRate: '0', source: 'app', ...o });
  const V1 = iv('0800101', '05/08/2026', 10000, { ivRequestId: 'IVR-V1' }), V2 = iv('1000102', '05/10/2026', 20000), V9 = iv('1100900', '20/11/2026', 10000);
  const V3 = iv('1200103', '20/12/2026', 5000), V5 = iv('1200105', '21/12/2026', 7000), V6 = iv('0700106', '06/07/2026', 8000); // not in the book yet
  const ymd = (d) => d.split('/').reverse().join('');
  const pk = (r, o = {}) => ({ id: r.peakIvId, code: r.ivNo, status: 'Approve', isVoid: 0, contactCode: 'CV', issuedDate: ymd(r.issueDate), preTaxAmount: r.preVat, netAmount: r.preVat * 1.07, remainAmount: r.preVat * 1.07, products: [], documentLink: 'https://doc.peakaccount.com/invoice?emi=' + r.peakIvId, ...o });
  const doc = (id) => peak().invoices.find((x) => x.id === id);
  // The link of an event is the one the API gives for the same document.
  const event = (id, eventType, o = {}) => call(null, 'POST', '/api/users?view=peak-hook&type=invoice', { PeakInvoices: { invoices: [{ ...doc(id), documentLink: link(doc(id)), ...o }] }, eventType }, { 'x-api-key': 'hookkey123' });
  const add = (...docs) => setPeak((p) => { p.invoices.push(...docs); });
  const change = (id, o) => setPeak((p) => { Object.assign(p.invoices.find((x) => x.id === id), o); });
  const kill = () => change(V1.peakIvId, { status: 'Voided', isVoid: 1 });
  const voided = async () => { kill(); await event(V1.peakIvId, 'Void'); };
  const again = () => add(pk(V1, { id: 'vNEW' })); // issued again: same number, another document
  const patch = (body) => call(ACCT, 'PATCH', '/api/invoice-requests', body);
  const fix = (kind, ivNo) => call(ACCT, 'POST', '/api/invoice-requests', { action: 'sales_fix', kind, ivNo });
  const admin = (action, o = {}) => call(ADMIN, 'PATCH', '/api/users', { action, ...o });
  const row = (D, v) => D.Invoices.find((r) => r.ivNo === v.ivNo) || {};
  const request = (D, id) => D.InvoiceRequests.find((r) => r.ivRequestId === id) || {};
  const edit = (D) => D.EditRequests.find((r) => r.editId === 'ED-V') || {};
  const back = (D) => row(D, V1).docStatus === 'Active' && row(D, V1).peakIvId === 'vNEW';
  const issued = (D) => !!row(D, V3).ivNo && request(D, 'IVR-V3').status === 'iv_issued';

  const PATHS = {
    'UI แก้ไข: ยกเลิก ให้เซลขอใหม่': { inv: V1, ready: kill, go: () => patch({ action: 'edit_done', editId: 'ED-V', voidReissue: true }), log: 'edit_done', chat: /ยกเลิก INV/, types: { V2: NL },
      saved: (D) => row(D, V1).docStatus === 'Cancelled' && request(D, 'IVR-V1').status === 'iv_void' && edit(D).status === 'done' },
    'UI แก้ไข: ใช้ INV อื่นแทน': { inv: V1, ready: kill, go: () => patch({ action: 'edit_done', editId: 'ED-V', replacedBy: V9.ivNo }), log: 'edit_done', chat: /แทน/, types: { V2: NL },
      saved: (D) => row(D, V1).docStatus === 'Replaced' && request(D, 'IVR-V1').status === 'iv_void' && edit(D).newDocNo === V9.ivNo },
    'UI แก้ไข: ออกใหม่เลขเดิม': { inv: V1, prep: voided, ready: again, go: () => patch({ action: 'edit_done', editId: 'ED-V' }), log: 'edit_done', chat: /✅ แก้ INV/, types: { V2: RE }, saved: (D) => back(D) && edit(D).status === 'done' },
    'UI อัปเดตจาก PEAK: ออกใหม่เลขเดิม': { inv: V1, prep: voided, ready: again, go: () => patch({ action: 'ar_refresh', ivNo: V1.ivNo }), log: 'ar_refresh', chat: null, types: { V2: RE }, saved: (D) => back(D) && request(D, 'IVR-V1').status === 'iv_issued' },
    'UI หน้า AR: เปลี่ยนสถานะเป็น Cancelled': { inv: V1, ready: () => {}, go: () => patch({ action: 'ar_update', ivNo: V1.ivNo, docStatus: 'Cancelled' }), log: 'ar_update', chat: null, types: { V2: NL }, saved: (D) => row(D, V1).docStatus === 'Cancelled' },
    'UI หน้าตรวจข้อมูล: ยกเลิกในสมุด': { inv: V1, ready: kill, go: () => fix('cancel_book', V1.ivNo), log: 'sales_fix', chat: null, types: { V2: NL }, saved: (D) => row(D, V1).docStatus === 'Cancelled' && request(D, 'IVR-V1').status === 'iv_void' },
    'UI หน้าตรวจข้อมูล: นำเข้าหน้าตามหนี้': { inv: V6, ready: () => add(pk(V6)), go: () => fix('import_book', V6.ivNo), log: 'sales_fix', chat: null, types: { V1: RE, V6: NL }, saved: (D) => Number(row(D, V6).preVat) === V6.preVat },
    'UI อนุมัติคำขอ INV': { inv: V3, ready: () => add(pk(V3)), go: () => patch({ ivRequestId: 'IVR-V3', action: 'issued', peakIvNo: V3.ivNo }), log: 'iv_issued', chat: /ออกแล้ว/, types: { V2: RE, V3: RE }, saved: issued },
    'UI ตรวจว่าอนุมัติใน PEAK แล้ว': { inv: V3, ready: () => add(pk(V3)), go: () => patch({ ivRequestId: 'IVR-V3', action: 'iv_check' }), log: 'iv_check', chat: /ออกแล้ว/, types: { V2: RE, V3: RE }, saved: issued },
    'Webhook อนุมัติ INV': { inv: V3, webhook: 1, ready: () => add(pk(V3)), go: () => event(V3.peakIvId, 'Approve'), log: 'invoice_Approve', chat: /ออกแล้ว/, types: { V2: RE, V3: RE }, saved: issued },
    'Webhook อนุมัติ INV (มาก่อน API ของ PEAK)': { inv: V3, webhook: 1, ready: () => add(pk(V3)), go: () => event(V3.peakIvId, 'Approve', { status: 'Draft' }), log: 'invoice_Approve', chat: /ออกแล้ว/, types: { V2: RE, V3: RE }, saved: issued },
    'Webhook ออกใหม่เลขเดิม': { inv: V1, webhook: 1, prep: voided, ready: again, go: () => event('vNEW', 'Approve'), log: 'invoice_Approve', chat: /♻️/, types: { V2: RE }, saved: back },
    'Webhook void INV': { inv: V1, webhook: 1, ready: kill, go: () => event(V1.peakIvId, 'Void'), log: 'invoice_Void', chat: /⚠️ INV .*void/, types: { V2: NL }, saved: (D) => row(D, V1).docStatus === 'Cancelled' && request(D, 'IVR-V1').status === 'iv_void' },
    'Webhook แก้ INV ใน PEAK': { inv: V1, webhook: 1, ready: () => change(V1.peakIvId, { issuedDate: '20261105' }), go: () => event(V1.peakIvId, 'Edit'), log: 'invoice_Edit', chat: /✏️/, types: { V2: NL }, saved: (D) => row(D, V1).issueDate === '05/11/2026' },
    'Webhook INV ออกตรงใน PEAK': { inv: V5, deal: V5.peakIvId, webhook: 1, ready: () => { add(pk(V5)); setPeak((p) => { p.classes[V5.peakIvId] = { G012: 'G012-00002' }; }); }, go: () => event(V5.peakIvId, 'Approve'), log: 'invoice_Approve', chat: /📥/, types: { V2: RE, V5: RE }, saved: (D) => !!row(D, V5).ivNo },
    'Admin ดึงประวัติ PEAK (CN เต็มใบ)': { inv: V1, ready: () => setPeak((p) => { p.creditNotes = [{ id: 'cV1', code: 'CN-V1', status: 'Approved', invoiceId: V1.peakIvId, invoiceCode: V1.ivNo, contactCode: 'CV', issuedDate: '20261215', preTaxAmount: 10000, netAmount: 10700 }]; }),
      go: () => admin('db_peak_history', { from: '2026-12-01', to: '2026-12-31' }), log: 'history_pull', chat: null, types: { V2: NL }, saved: (D) => D.PeakHistory.some((h) => h.peakCnId === 'cV1') },
  };

  // The same start for each: V1, V2 and V9 in the book with their computed types, a request for V3 waiting, no fault.
  async function reset() {
    setPeak((p) => {
      Object.assign(p, { step: {}, chat: [], creditNotes: [], classes: { ...p.classes, [V5.peakIvId]: {} }, invoices: p.invoices.filter((x) => !/^v/.test(x.id)).concat([V1, V2, V9].map((r) => pk(r))) });
      if (!p.contacts.some((c) => c.code === 'CV')) p.contacts.push({ id: 'cV', code: 'CV', name: 'ลูกค้า V', taxNumber: TV, branchCode: '00000' });
    });
    const ir = (id, v, status, o = {}) => ({ ivRequestId: id, createdAt: '01/08/2026 10:00', requestedBy: BEE, salesName: 'Bee', qtNo: v.qtNo, company: 'ลูกค้า V', taxId: TV, segment: 'B2B', wantedIssueDate: v.issueDate, billing: 'Full', amountPreVat: v.preVat, amountInclVat: v.preVat * 1.07, creditTermDays: 30, status, peakIvNo: v.ivNo, peakIvId: v.peakIvId, branch: '00000', whtRate: '0', ...o });
    seedDb({ Invoices: [V1, V2, V9], PeakHistory: [], DealTypeLog: [], SyncLog: [],
      Requests: [{ requestId: 'RQ-V3', createdAt: '19/12/2026 10:00', requestedBy: BEE, salesName: 'Bee', segment: 'B2B', company: 'ลูกค้า V', taxId: TV, clientCode: 'CV', peakQtNo: V3.qtNo, status: 'iv_requested', totalPreVat: 5000, totalInclVat: 5350 }],
      InvoiceRequests: [ir('IVR-V1', V1, 'iv_issued'), ir('IVR-V3', V3, 'iv_draft', { requestId: 'RQ-V3' })],
      EditRequests: [{ editId: 'ED-V', createdAt: '20/12/2026 10:00', requestedBy: BEE, salesName: 'Bee', docType: 'INV', docNo: V1.ivNo, refId: 'IVR-V1', company: 'ลูกค้า V', reason: 'x', status: 'new' }],
      // The report says 1,000 less than PEAK: the import brings the row in line, which makes the step due.
      PeakInvoices: [{ ivNo: V6.ivNo, issueDate: V6.issueDate, dueDate: '05/08/2026', status: 'Approve', company: 'ลูกค้า V', taxId: TV, qtNo: V6.qtNo, product: 'B2B x', preVat: V6.preVat - 1000, total: V6.preVat * 1.07 }] });
    const [s, j] = await admin('db_dealtype_recompute', { dryRun: false });
    if (s !== 200) throw new Error('reset: ' + JSON.stringify(j));
  }
  // An ordinary change elsewhere (V9 moved by a day in PEAK): the next run of the step, naming none of the INVs above.
  const nextRun = () => { const d = doc(V9.peakIvId).issuedDate === '20261120' ? '20261121' : '20261120'; change(V9.peakIvId, { issuedDate: d }); return event(V9.peakIvId, 'Edit'); };
  const typesOk = (p, D = db()) => Object.entries(p.types).every(([k, t]) => row(D, { V1, V2, V3, V5, V6 }[k]).dealType === t);
  // The line of a run that did not finish: INV number in the reference, number and deal key in the detail.
  const named = (p, l) => !!l && l.reference === p.inv.ivNo && l.detail.endsWith(` · INV ${p.inv.ivNo} ดีล ${p.deal || p.inv.qtNo}`);
  // The way in brings an INV that has no type yet (see `include` of dealtype.after()).
  const first = (p) => p.inv !== V1;
  // What is stored and sent at this moment; [] = everything this way must leave behind is there.
  const missing = (p, D = db(), chat = peak().chat || []) => [!p.saved(D) && 'saved', !D.SyncLog.some((l) => l.event === p.log) && 'SyncLog', p.chat && !chat.some((c) => p.chat.test(c.text)) && 'chat'].filter(Boolean);
  // The trace of the request: everything saved, then its SyncLog line, then the chat, then the step, then nothing.
  const inOrder = (p, lines) => {
    const step = lines.indexOf('after start'), log = lines.indexOf('log ' + p.log), chat = lines.indexOf('chat'), saves = lines.map((l, i) => (l.startsWith('save ') ? i : -1));
    return log >= 0 && Math.max(...saves) < log && (p.chat ? log < chat && chat < step : chat < 0 && log < step) && step === lines.length - 2 && lines[step + 1] === 'after end';
  };
  return { PATHS, reset, nextRun, typesOk, named, first, missing, inOrder, event, add, pk, kill, doc, V: { V1, V2, V3, V5, V6, V9 }, admin, patch };
};
