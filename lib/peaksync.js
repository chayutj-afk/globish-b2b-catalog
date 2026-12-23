// Bring the app in line with a document as it now is in PEAK (accounting edited or voided it there).
// Used by the PEAK webhook (lib/peakhook.js) and by the "↻ อัปเดตจาก PEAK" buttons, so both give the
// same result. Nothing here writes to PEAK.
//
//   INV approved, then edited  → AR row (pre-VAT, issue date, credit term, WHT, customer code, link) + INV request amounts
//   INV voided                 → AR row Cancelled (out of the debt totals), INV request iv_void (QT balance freed)
//   RT voided                  → RT request rt_void, RT No. cleared on the AR row (back to "waiting for receipt")
//   classification (G012/G013/G014) → read back from PEAK and kept as JSON on the row (classes: true)

const hub = require('./hub');
const peak = require('./peak');

const num = (x) => Number(String(x ?? '').replace(/,/g, '')) || 0;
const r2 = (n) => Math.round(n * 100) / 100;
const up = (s) => String(s || '').trim().toUpperCase();
const isVoid = (d) => !!(d && (Number(d.isVoid) === 1 || /void/i.test(d.status || '')));
const isApproved = (d) => !!(d && !isVoid(d) && /approve/i.test(d.status || ''));
const dmyOf = (ymd) => { const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(ymd || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const dayMs = (dmy) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(dmy || '')); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : null; };
// Is this row the PEAK document d? By PEAK id when the row has one (PEAK reuses the number of a voided
// document, so two documents can share a code); by number only for rows that never got an id (imported).
const same = (rowId, rowCode, d) => (rowId && d.id ? rowId === d.id : !!d.code && up(rowCode) === up(d.code));
// A company name without its legal form and spacing: "บริษัท วันไทย จำกัด" and "วันไทย" are the same company.
const coreName = (n) => String(n || '').toLowerCase()
  .replace(/บริษัท|ห้างหุ้นส่วนจำกัด|ห้างหุ้นส่วนสามัญ|ห้างหุ้นส่วน|\(มหาชน\)|มหาชน|จำกัด|สำนักงานใหญ่|หจก\.?|บจก\.?|บมจ\.?/g, '')
  .replace(/\b(co|company|ltd|limited|plc|public|inc|corp|corporation|head office)\b\.?/g, '')
  .replace(/[\s.,()\-]/g, '');
// What a row (AR / request) should take from a PEAK contact. The name and tax ID only when the document moved to
// another contact: a PEAK document keeps the name it was issued under, and the API gives only the contact's name
// today, so a contact renamed later (same tax ID, new company name) must not rename documents issued under the old
// name. PEAK keeps a company's name without "บริษัท … จำกัด", so the same company is not "renamed" to its bare name.
function contactFields(c, row, moved, taxToo = moved) {
  const f = {}, changes = [];
  if (moved && c.name && c.name !== row.company && coreName(c.name) !== coreName(row.company)) { f.company = c.name; changes.push(`ชื่อลูกค้า "${row.company || '-'}" → "${c.name}"`); }
  if (moved && taxToo) {
    // A learner's tax ID is their ID card number: shown masked. No usable number in PEAK → cleared, never left as
    // the old company's (a learner's name with a company's tax ID would go out on collection and WHT papers).
    const tax = String(c.taxNumber || '').replace(/\D/g, ''), was = String(row.taxId || '').replace(/\D/g, '');
    if (tax.length === 13 && tax !== was) { f.taxId = tax; changes.push(`เลขผู้เสียภาษี ${mask(was)} → ${mask(tax)}`); }
    else if (tax.length !== 13 && was) { f.taxId = ''; changes.push(`ลูกค้าใหม่ ${c.code} ไม่มีเลขผู้เสียภาษี 13 หลักใน PEAK: ล้างเลขเดิมออก ตรวจใน PEAK`); }
  }
  const b = c.branchCode || '00000';
  if (b !== String(row.branch || '')) { f.branch = b; changes.push(`สาขา ${row.branch || '-'} → ${b}`); }
  return { f, changes };
}
const mask = (t) => (t ? `…${String(t).slice(-4)}` : '-');
const reqFields = (f) => Object.fromEntries(['company', 'taxId', 'branch'].filter((k) => f[k] !== undefined).map((k) => [k, f[k]]));

// QT edited in PEAK onto another contact (e.g. a company's QT re-issued in a learner's name): the request follows it,
// and so do its INV requests that have no INV yet (an issued INV follows its own document in syncInvoice).
async function syncQuotationContact(row, q) {
  if (!row || !q || !q.contactCode || isVoid(q) || up(q.contactCode) === up(row.clientCode)) return [];
  // A row with no client code yet (imported) only learns the code: that is not a move, and a contact renamed since
  // must not rename the document.
  if (!row.clientCode) { await hub.updateRow('Requests', row._row, { clientCode: q.contactCode }); row.clientCode = q.contactCode; return []; }
  const c = await peak.getContactByCode(q.contactCode);
  // Not found: logged once per read, no Chat message (it would repeat on every event until the code is fixed).
  if (!c) { await hub.log('catalog', 'qt_contact_missing', row.requestId, `ไม่พบลูกค้า ${q.contactCode} ใน PEAK ตรวจรหัสลูกค้าใน QT`).catch(() => {}); return []; }
  const was = { code: row.clientCode, tax: String(row.taxId || '').replace(/\D/g, '') };
  const t = contactFields(c, row, true);
  const f = { clientCode: q.contactCode, ...t.f, updatedAt: hub.sheetDateTime() };
  await hub.updateRow('Requests', row._row, f);
  Object.assign(row, f);
  const rf = reqFields(t.f);
  if (Object.keys(rf).length) {
    // Only INV requests billed to the QT's own customer: one Sales asked to bill to another entity keeps its customer.
    const mine = (x) => !x.billToRelation && (!x.taxId || String(x.taxId).replace(/\D/g, '') === was.tax);
    for (const v of (await hub.readTable('InvoiceRequests')).filter((x) => x.requestId === row.requestId && !x.peakIvNo && !['rejected', 'iv_void'].includes(x.status) && mine(x))) {
      await hub.updateRow('InvoiceRequests', v._row, rf);
    }
  }
  return [`ลูกค้า ${was.code || '-'} → ${q.contactCode}`, ...t.changes];
}

// An INV accounting made in PEAK itself (no request in the app, e.g. a learner with no tax ID the request form
// cannot take) goes into the AR book when PEAK approves it, so nobody has to export and upload a report for it.
// The seller and customer group come from its QT's request when the app knows that QT.
// An INV added from PEAK (no request) counts on its QT as billed outside the app (openingInvoiced): a void or a new
// amount in PEAK moves that figure with it, so the QT's balance stays right.
async function qtBilled(a, delta) {
  if (!delta || a.source !== 'peak-auto' || !a.requestId || a.ivRequestId) return;
  const q = (await hub.readTable('Requests')).find((x) => x.requestId === a.requestId);
  if (!q) return;
  const v = Math.max(0, Math.round((num(q.openingInvoiced) + delta) * 100) / 100);
  await hub.updateRow('Requests', q._row, { openingInvoiced: v || '' });
}

// Only INVs issued from AUTO_FROM on are added this way; older ones stay with the /recon import (accounting may
// already have judged them there).
const AUTO_FROM = Date.UTC(2026, 11, 1);
async function addFromPeak(iv, { qt = null, dealType = true } = {}) {
  const ar = require('./ar');
  const ivNo = up(iv.code), issueDate = dmyOf(iv.issuedDate), dueDate = dmyOf(iv.dueDate);
  const issue = dayMs(issueDate), due = dayMs(dueDate);
  // Only the date-less is dropped here: an INV voided and issued again under its old number keeps its old date,
  // and its cancelled row must still be found below (the 1 Dec limit is for adding new rows only).
  if (!ivNo || issue === null) return { skip: 'before auto-add' };
  // The event can be stale (an Approve retried after a void): PEAK is asked once more before anything is added.
  const fresh = await peak.getInvoice(iv.id);
  if (!fresh || Number(fresh.isVoid) === 1 || /void/i.test(fresh.status || '') || !/approve/i.test(fresh.status || '')) return { skip: 'not approved in PEAK now' };
  iv = { ...iv, ...fresh };
  const book = await hub.readTable('Invoices');
  if (book.some((x) => x.peakIvId === iv.id)) return { skip: 'already in the book' };
  // PEAK reuses a voided document's number: a row with the same number (even cancelled) blocks the add, since many
  // places find AR rows by number. Accounting is told instead of the INV going missing silently.
  if (book.some((x) => up(x.ivNo) === ivNo && !['Cancelled', 'Replaced'].includes(x.docStatus))) return { skip: 'number in use', ivNo };
  if (book.some((x) => up(x.ivNo) === ivNo)) return { skip: 'number of a cancelled row', ivNo };
  if (issue < AUTO_FROM) return { skip: 'before auto-add' };
  // Accounting's verdict on /recon (checked / cancelled in PEAK / not in PEAK) stands.
  const pr = (await hub.readTable('PeakInvoices').catch(() => [])).find((x) => up(x.ivNo) === ivNo);
  if (pr && /^(ok|void|book)\|/.test(String(pr.review || ''))) return { skip: 'judged on /recon' };
  const c = iv.contactCode ? await peak.getContactByCode(iv.contactCode).catch(() => null) : null;
  const tax = String((c && c.taxNumber) || '').replace(/\D/g, '');
  const pre = Number(iv.preTaxAmount) || 0, wht = Number(iv.whtAmount) || 0;
  // Nearest allowed rate (0, 1, 2, 3, 5 %): PEAK's WHT is rounded per line.
  const pct = pre > 0 ? (wht / pre) * 100 : 0;
  const rate = ar.WHT_RATES.map(Number).reduce((bst, r) => (Math.abs(r - pct) < Math.abs(bst - pct) ? r : bst), 0);
  // Seller and group from the QT's request, following the team that sold it (as for an INV from a request).
  let seg = (qt && qt.segment) || '';
  if (seg === 'B2B' && qt.requestedBy) {
    const u = (await hub.readTable('Users').catch(() => [])).find((x) => String(x.email || '').toLowerCase() === String(qt.requestedBy).toLowerCase());
    if (u && String(u.team || '').toLowerCase() === 'b2c') seg = 'B2C';
  }
  const at = hub.sheetDateTime();
  await hub.appendRows('Invoices', [{ ivNo, issueDate, segment: seg, salesEmail: (qt && qt.requestedBy) || '', salesName: (qt && qt.salesName) || '',
    clientCode: iv.contactCode || '', company: (c && c.name) || '', taxId: tax.length === 13 ? tax : '', branch: tax.length === 13 ? (c.branchCode || '00000') : '',
    qtNo: up(iv.referenceCode || (qt && qt.peakQtNo) || ''), requestId: (qt && qt.requestId) || '', preVat: Math.round(pre * 100) / 100,
    creditTermDays: due !== null ? Math.max(0, Math.round((due - issue) / 86400e3)) : 30, whtRate: String(rate / 100),
    docStatus: 'Active', commitDate: dueDate || issueDate, source: 'peak-auto', peakIvId: iv.id, peakDocLink: iv.documentLink || '',
    note: `ออกใน PEAK โดยตรง ระบบเพิ่มเข้าหน้าตามหนี้อัตโนมัติ (${at})${c ? '' : ' · อ่านชื่อลูกค้าจาก PEAK ไม่ได้ กด "อัปเดตจาก PEAK"'}` }]);
  // The QT's balance: this INV was billed outside the request flow, so it counts as already invoiced on the QT
  // (the request page then does not offer it again, and Sales cannot ask for it twice).
  if (qt && qt.requestId) await qtBilled({ source: 'peak-auto', requestId: qt.requestId }, pre);
  // Customer group, classification and (when the QT did not say) the seller as PEAK has them.
  await syncInvoice(iv, { classes: true, dealType: false }).catch(() => null);
  // Two events for the same INV at once (Create + Approve, a retry): the later row is set aside, not counted twice.
  const mine = (await hub.readTable('Invoices')).filter((x) => x.peakIvId === iv.id && x.docStatus !== 'Replaced');
  for (const extra of mine.slice(1)) { await hub.updateRow('Invoices', extra._row, { docStatus: 'Replaced', note: `${extra.note || ''} · ซ้ำกับแถวแรกของ INV เดียวกัน (เพิ่มพร้อมกันสองครั้ง)`.slice(0, 500) }); await qtBilled(extra, -num(extra.preVat)); }
  if (mine.length > 1) return { skip: 'added twice at once', ivNo };
  let row = mine[0];
  // Already paid when it reached the app: no payment event will follow, so the payment is recorded now.
  if (row && Number(iv.remainAmount) <= 0.01 && Number(iv.paymentAmount) > 0) {
    const pays = iv.paidPayments || iv.payments || [];
    const last = pays.map((x) => x.paymentDate || x.paidDate).filter(Boolean).sort().pop();
    const pp = ar.fromPeakPayment(row, { payDate: dmyOf(last) || issueDate, cheque: await peak.isChequePayment(pays).catch(() => false) });
    await hub.updateRow('Invoices', row._row, { ...pp.fields, ...(pp.mode === 'paid' ? { paidAmount: Number(iv.paymentAmount) || '' } : {}) });
  }
  // B2B deal type from PEAK history (lib/dealtype.js), last and never failing the add. dealType: false = the caller does
  // it (dealTypeDue), after telling people.
  if (dealType) await require('./dealtype').after('peak_auto', [iv.id], [row]);
  return { ivNo, ...(dealType ? {} : { dealTypeDue: 'peak_auto', inv: row }), company: (c && c.name) || '', seller: (row && (row.salesName || row.salesEmail)) || '', sellerEmail: (row && row.salesEmail) || '' };
}

// A QT accounting made in PEAK itself (no request in the app) joins the Sales Desk once approved, as an imported
// request (LEGACY-…): the seller and customer group come from the QT's classification in PEAK (Sales Performance,
// customer type), so it counts for that seller on the sales page and its INVs find it.
async function addQtFromPeak(q) {
  const code = up(q.code), issueDate = dmyOf(q.issuedDate), issue = dayMs(issueDate);
  if (!code || issue === null || issue < AUTO_FROM) return { skip: 'before auto-add' };
  const fresh = await peak.getQuotation(q.id).catch(() => null);
  if (!fresh || isVoid(fresh) || !/approve|accept/i.test(fresh.status || '')) return { skip: 'not approved in PEAK now' };
  q = { ...q, ...fresh };
  const rows = await hub.readTable('Requests');
  if (rows.some((r) => r.peakQtId === q.id)) return { skip: 'already in the app' };
  // The app's own QT (its Draft carries the request ID as reference) whose request lost the link: not a new one.
  const own = q.reference && rows.find((r) => r.requestId === String(q.reference).trim());
  if (own) return { skip: 'belongs to a request', qtNo: code, requestId: own.requestId };
  // PEAK reuses a voided QT's number: a live request with that number blocks the add (accounting is told).
  if (rows.some((r) => up(r.peakQtNo) === code && !['qt_error', 'rejected', 'cancelled'].includes(r.status))) return { skip: 'number in use', qtNo: code };
  const c = q.contactCode ? await peak.getContactByCode(q.contactCode).catch(() => null) : null;
  const tax = String((c && c.taxNumber) || '').replace(/\D/g, '');
  const at = hub.sheetDateTime();
  let requestId = `LEGACY-${code}`;
  if (rows.some((x) => x.requestId === requestId)) requestId = `LEGACY-${code}-${Date.now().toString(36).toUpperCase()}`;
  await hub.appendRows('Requests', [{ requestId, createdAt: `${issueDate} 00:00`, requestedBy: '', salesName: '', segment: '', clientCode: q.contactCode || '',
    company: (c && c.name) || q.contactName || '', taxId: tax.length === 13 ? tax : '', branch: tax.length === 13 ? (c.branchCode || '00000') : '', docLang: 'TH',
    status: 'qt_approved', note: `ออก QT ใน PEAK โดยตรง ระบบเพิ่มเข้า Sales Desk อัตโนมัติ (${at})`, peakQtNo: code, peakQtId: q.id,
    totalPreVat: Number(q.preTaxAmount) || 0, totalInclVat: Number(q.netAmount) || 0, vatMode: Number(q.taxStatus) === 1 ? 'incl' : 'excl',
    qtApprovedAt: at, updatedAt: at, peakDocLink: q.documentLink || '' }]);
  // Two events at once (a retry while the first was still working): only the first row stays.
  const twins = (await hub.readTable('Requests')).filter((r) => r.peakQtId === q.id && r.status !== 'cancelled');
  for (const extra of twins.slice(1)) await hub.updateRow('Requests', extra._row, { status: 'cancelled', note: `${extra.note || ''} · ซ้ำกับคำขอ ${twins[0].requestId} (เพิ่มพร้อมกันสองครั้ง)`.slice(0, 500) });
  if (twins.length > 1 && twins[0].requestId !== requestId) return { skip: 'added twice at once' };
  const row = twins[0];
  if (row) await syncQuotationClasses(row, q).catch(() => false);
  const now = (await hub.readTable('Requests')).find((r) => r.requestId === requestId) || {};
  return { qtNo: code, requestId, company: now.company || '', seller: now.salesName || now.requestedBy || '', sellerEmail: now.requestedBy || '' };
}

const json = (o) => (o && Object.keys(o).length ? JSON.stringify(o) : '');
const noteAdd = (old, t) => [old, t].filter(Boolean).join(' · ').slice(0, 500);

// Who PEAK says sold it (G014 Sales Performance item → Users.salesPerf / ClassRules seller rule).
async function sellerOf(c, pre) {
  const code = c && c.G014;
  if (!code) return null;
  const users = pre ? pre.users : await hub.readTable('Users').catch(() => []);
  let u = users.find((x) => String(x.salesPerf || '').trim() === code);
  if (!u) {
    const rule = (pre ? pre.rules : await hub.readTable('ClassRules').catch(() => [])).find((x) => x.group === 'G014' && x.scope === 'user' && x.item === code);
    if (rule) u = users.find((x) => String(x.email).toLowerCase() === String(rule.key).toLowerCase()) || { email: rule.key, name: '' };
  }
  return u ? { email: String(u.email).toLowerCase(), name: u.name || u.email } : null;
}

async function classesOf(id, type) {
  if (!id) return null;
  try { return await peak.getClassifications(id, type); } catch { return null; }
}

// Returns { changes: [...], ar, req } or null when the INV is not in the app. ar = the AR row as it was, inv = as it is now.
// dealType: false = the caller refreshes the deal types itself (dealTypeDue says why, inv which INV), after its own remaining writes.
async function syncInvoice(iv, { classes = false, dealType = true } = {}) {
  if (!iv || (!iv.id && !iv.code)) return null;
  const [ivreqs, invs] = await Promise.all([hub.readTable('InvoiceRequests'), hub.readTable('Invoices')]);
  const a = invs.find((x) => iv.id && x.peakIvId === iv.id) || invs.find((x) => same(x.peakIvId, x.ivNo, iv));
  const r = ivreqs.find((x) => iv.id && x.peakIvId === iv.id) || ivreqs.find((x) => same(x.peakIvId, x.peakIvNo, iv) && x.status !== 'rejected');
  if (!a && !r) return null;
  const at = hub.sheetDateTime();
  const changes = [];
  let classError = false;

  if (isVoid(iv)) {
    if (a && a.docStatus !== 'Cancelled') {
      await hub.updateRow('Invoices', a._row, { docStatus: 'Cancelled', note: noteAdd(a.note, `INV ถูก void ใน PEAK (${at})`) });
      await qtBilled(a, -num(a.preVat));
      changes.push('AR: ยกเลิก');
    }
    if (r && r.status !== 'iv_void') {
      await hub.updateRow('InvoiceRequests', r._row, { status: 'iv_void', accountNote: noteAdd(r.accountNote, `INV ${up(iv.code)} ถูก void ใน PEAK ยอดนี้กลับไปเป็นยอดคงเหลือของ QT`), updatedAt: at });
      changes.push('คำขอ INV: ถูก void');
    }
    // The deal (and later deals of the customer) no longer count this INV. Last: the void itself is saved by now.
    const dealTypeDue = changes.includes('AR: ยกเลิก') ? 'void' : '';
    if (dealType && dealTypeDue) await require('./dealtype').after(dealTypeDue, [], [a]);
    return { changes, ar: a, inv: a, req: r, void: true, dealTypeDue };
  }
  if (!isApproved(iv)) return { changes, ar: a, req: r };

  const incl = Number(iv.taxStatus) === 1;
  const pre = r2(num(iv.preTaxAmount) || (incl ? num(iv.netAmount) / 1.07 : 0));
  const iss = dmyOf(iv.issuedDate), due = dmyOf(iv.dueDate);
  const term = iss && due ? Math.round((dayMs(due) - dayMs(iss)) / 86400e3) : null;

  let moves = false, inv = a;
  if (a) {
    const f = {};
    if (pre && Math.abs(pre - num(a.preVat)) > 0.009) { f.preVat = pre; changes.push(`ยอดก่อน VAT ${num(a.preVat)} → ${pre}`); await qtBilled(a, pre - num(a.preVat)); }
    if (iss && dayMs(iss) !== dayMs(a.issueDate)) { f.issueDate = iss; changes.push(`วันที่ออก ${a.issueDate || '-'} → ${iss}`); }
    if (term !== null && term >= 0 && term !== num(a.creditTermDays)) { f.creditTermDays = term; changes.push(`เครดิต ${a.creditTermDays || 0} → ${term} วัน`); }
    if (pre && iv.whtAmount !== null && iv.whtAmount !== undefined) {
      const w = Math.round((num(iv.whtAmount) / pre) * 100) / 100;
      const wr = String(a.whtRate || ''), cur = wr.includes('%') || num(wr) >= 1 ? num(wr) / 100 : num(wr);
      if ([0, 0.01, 0.02, 0.03, 0.05].includes(w) && Math.abs(w - cur) > 0.001) { f.whtRate = String(w); changes.push(`หัก ณ ที่จ่าย ${Math.round(cur * 100)}% → ${Math.round(w * 100)}%`); }
    }
    if (iv.contactCode && up(iv.contactCode) !== up(a.clientCode)) { f.clientCode = iv.contactCode; changes.push(`ลูกค้า ${a.clientCode || '-'} → ${iv.contactCode}`); }
    // The customer's branch as PEAK has it now: read when the INV moved to another contact, and on an explicit refresh.
    // The name is taken only when the INV moved to another contact. A PEAK document keeps the name it was issued
    // under, and the API gives only the contact's name today: a contact renamed later (same tax ID, new company
    // name) must not rename the INVs issued under the old name.
    // Moved: the INV now points at another contact than the row (as before, a row with no code counts as moved).
    // A row that had a code reads the new contact by its code and takes its tax ID too; a row with no code yet
    // (imported) still finds the contact through its own tax ID, so its tax ID is never replaced or cleared.
    // A row with no name yet (added from PEAK while the contact could not be read) also reads it by code.
    const moved = !!f.clientCode, noName = !a.company && a.source === 'peak-auto', byCode = (moved && !!a.clientCode) || noName;
    if (iv.contactCode && (byCode || ((moved || classes) && a.taxId))) {
      try {
        // Moved to another contact (e.g. a company's INV re-issued in a learner's name): read that contact by its code,
        // since its tax ID is not the old one. On a plain refresh, the old tax ID finds the same contact's branch.
        const c = byCode ? await require('./peak').getContactByCode(iv.contactCode)
          : (await require('./peak').findContacts(a.taxId)).find((x) => up(x.code) === up(iv.contactCode));
        if (!c && byCode) changes.push(`ไม่พบลูกค้า ${iv.contactCode} ใน PEAK (ชื่อและเลขผู้เสียภาษียังเป็นของเดิม) ตรวจรหัสลูกค้าใน INV`);
        if (c) {
          const t = contactFields(c, a, moved || noName, moved && !!a.clientCode);
          Object.assign(f, t.f); changes.push(...t.changes);
          if (r) { const rf = reqFields(t.f); if (Object.keys(rf).length) await hub.updateRow('InvoiceRequests', r._row, rf); }
        }
      } catch (e) { changes.push('อ่านชื่อลูกค้าจาก PEAK ไม่ได้ (ลองใหม่ภายหลัง)'); }
    }
    // Same PEAK document, new number (PEAK gives an INV another number when accounting changes it):
    // follow the number, unless another AR row already carries it.
    const newNo = up(iv.code);
    if (iv.id && a.peakIvId === iv.id && newNo && newNo !== up(a.ivNo) && !invs.some((x) => x !== a && up(x.ivNo) === newNo)) {
      const old = a.ivNo;
      f.ivNo = newNo; changes.push(`เลข INV ${old} → ${newNo}`);
      if (r && up(r.peakIvNo) !== newNo) await hub.updateRow('InvoiceRequests', r._row, { peakIvNo: newNo, updatedAt: at });
      const fus = await hub.readTable('FollowUps').catch(() => []);
      for (const x of fus.filter((y) => up(y.ivNo) === up(old))) await hub.updateRow('FollowUps', x._row, { ivNo: newNo });
      f.note = noteAdd(a.note, `เลขเดิม ${old} (PEAK เปลี่ยนเลข ${at})`);
    }
    if (iv.id && a.peakIvId !== iv.id) f.peakIvId = iv.id;
    if (iv.documentLink && iv.documentLink !== a.peakDocLink) { f.peakDocLink = iv.documentLink; if (a.peakDocLink) changes.push('ลิงก์เอกสารชี้ไปใบที่ใช้อยู่ใน PEAK'); }
    if (classes) {
      const c = await classesOf(iv.id, 102);
      if (!c) classError = true;
      else {
        if (json(c) !== (a.classPicks || '')) { f.classPicks = json(c); changes.push('กลุ่มจัดประเภท'); }
        // Imported INVs had their customer group and seller guessed from the old sheets; PEAK's classification is the record.
        // So did INVs the webhook added on its own (made in PEAK itself) when the row has no seller or group yet.
        const legacy = String(a.ivRequestId || '').startsWith('LEGACY-') || (a.source === 'peak-auto' && !a.ivRequestId && !a.salesEmail);
        const seg = legacy || (a.source === 'peak-auto' && !a.segment) ? segOf(c, a.segment) : '';
        if (seg && seg !== a.segment) { f.segment = seg; changes.push(`กลุ่มลูกค้า ${a.segment || '-'} → ${seg} (ตาม PEAK)`); }
        const who = legacy ? await sellerOf(c) : null;
        if (who && who.email !== String(a.salesEmail || '').toLowerCase()) {
          f.salesEmail = who.email; f.salesName = who.name; changes.push(`เซล ${a.salesName || '-'} → ${who.name} (ตาม Sales Performance ใน PEAK)`);
          if (r && String(r.ivRequestId).startsWith('LEGACY-')) await hub.updateRow('InvoiceRequests', r._row, { requestedBy: who.email, salesName: who.name });
        }
      }
    }
    if (Object.keys(f).length) {
      await hub.updateRow('Invoices', a._row, f);
      inv = { ...a, ...f };
      moves = ['preVat', 'issueDate', 'clientCode', 'taxId', 'segment'].some((k) => k in f);
    }
  }
  if (r) {
    const f = {};
    if (pre && Math.abs(pre - num(r.amountPreVat)) > 0.009) f.amountPreVat = pre;
    const net = num(iv.netAmount);
    if (net && num(r.amountInclVat) && Math.abs(net - num(r.amountInclVat)) > 0.009) f.amountInclVat = net;
    if (iv.id && r.peakIvId !== iv.id) f.peakIvId = iv.id;
    if (iv.documentLink && iv.documentLink !== r.peakDocLink) f.peakDocLink = iv.documentLink;
    if (Object.keys(f).length) { f.updatedAt = at; await hub.updateRow('InvoiceRequests', r._row, f); if (!a && f.amountPreVat) changes.push(`ยอดคำขอ INV → ${pre}`); }
  }
  // Amount, date, customer or tax ID moved: the deal type may follow. Last, after every write above.
  const dealTypeDue = moves ? 'edit' : '';
  if (dealType && dealTypeDue) await require('./dealtype').after(dealTypeDue, [], [inv]);
  return { changes, ar: a, inv, req: r, classError, dealTypeDue };
}

// Returns { changes: [...] } or null when the receipt is not in the app.
async function syncReceipt(rt, { classes = false } = {}) {
  if (!rt || (!rt.id && !rt.code)) return null;
  const [rts, invs] = await Promise.all([hub.readTable('ReceiptRequests'), hub.readTable('Invoices')]);
  const q = rts.find((x) => rt.id && x.peakRtId === rt.id) || rts.find((x) => same(x.peakRtId, x.peakRtNo, rt) && x.status !== 'rejected');
  // Our receipt with this number is a different PEAK document (PEAK reused the number of a voided one): not ours.
  if (!q && rt.id && rts.some((x) => x.peakRtId && x.peakRtId !== rt.id && rt.code && up(x.peakRtNo) === up(rt.code) && x.status !== 'rejected')) return null;
  // An INV paid in rounds lists several receipt numbers ("A, B").
  const has = (x) => String(x.rtNo || '').split(/\s*,\s*/).map(up).includes(up(rt.code));
  const ars = rt.code ? invs.filter(has) : [];
  if (!q && !ars.length) return null;
  const at = hub.sheetDateTime();
  const changes = [];
  if (isVoid(rt)) {
    if (q && q.status !== 'rt_void') {
      await hub.updateRow('ReceiptRequests', q._row, { status: 'rt_void', accountNote: noteAdd(q.accountNote, `ใบเสร็จ ${up(rt.code)} ถูก void ใน PEAK`), updatedAt: at });
      changes.push('คำขอใบเสร็จ: ถูก void');
    }
    for (const a of ars) {
      await hub.updateRow('Invoices', a._row, { rtNo: String(a.rtNo || '').split(/\s*,\s*/).filter((x) => x && up(x) !== up(rt.code)).join(', '), note: noteAdd(a.note, `ใบเสร็จ ${up(rt.code)} ถูก void ใน PEAK รอออกใบเสร็จใหม่ (${at})`) });
      changes.push(`ลบเลขใบเสร็จออกจาก ${a.ivNo}`);
    }
    return { changes, void: true };
  }
  if (q) {
    const f = {};
    if (rt.documentLink && rt.documentLink !== q.peakDocLink) f.peakDocLink = rt.documentLink;
    if (classes) {
      const c = await classesOf(rt.id || q.peakRtId, 103);
      if (c && json(c) !== (q.classPicks || '')) { f.classPicks = json(c); changes.push('กลุ่มจัดประเภท'); }
    }
    if (Object.keys(f).length) { f.updatedAt = at; await hub.updateRow('ReceiptRequests', q._row, f); }
  }
  return { changes };
}

// QT classification read back onto Requests.classPicks (the next INV from this QT follows it).
async function syncQuotationClasses(row, q) {
  if (!row || !q || !q.id) return false;
  const c = await classesOf(q.id, 101);
  if (!c || !Object.keys(c).length) return false;
  const j = json(c);
  const f = {};
  if (j !== (row.classPicks || '')) f.classPicks = j;
  // Imported QTs got their customer type from the contact code; the QT's own classification is better.
  if (String(row.requestId || '').startsWith('LEGACY-')) {
    const seg = segOf(c, row.segment);
    if (seg && seg !== row.segment) f.segment = seg;
    const who = await sellerOf(c);
    if (who && who.email !== String(row.requestedBy || '').toLowerCase()) { f.requestedBy = who.email; f.salesName = who.name; }
  }
  if (!Object.keys(f).length) return false;
  await hub.updateRow('Requests', row._row, f);
  Object.assign(row, f);
  return true;
}

// Customer type from a document's classification (G012 customer type, else G013 business unit B2B).
function segOf(c, current) {
  if (!c) return '';
  if (c.G012 === 'G012-00002' || (!c.G012 && c.G013 === 'G013-00001')) return 'B2B';
  if (c.G012 === 'G012-00003') return 'B2S';
  if (c.G012 === 'G012-00001' && !['B2C', 'B2E', 'MaoMao'].includes(current)) return 'B2C';
  // No customer type on the document: the business unit says it (B2C Premium → B2C, B2C Mao Mao → MaoMao).
  if (!c.G012 && c.G013 === 'G013-00002' && !['B2C', 'B2E', 'MaoMao'].includes(current)) return 'B2C';
  if (!c.G012 && c.G013 === 'G013-00005' && current !== 'MaoMao') return 'MaoMao';
  return '';
}

// One-off: read the PEAK classification of every imported document (by number, one read each) and fix
// the customer type and seller guessed from the old sheets. kind 'inv' | 'qt', a slice per call.
async function reclassLegacy(kind, offset = 0, limit = 10) {
  const [users, rules] = await Promise.all([hub.readTable('Users'), hub.readTable('ClassRules').catch(() => [])]);
  const pre = { users, rules };
  const out = { kind, offset, done: 0, changed: 0, notFound: 0, errors: 0, log: [] };
  if (kind === 'qt') {
    const all = (await hub.readTable('Requests')).filter((r) => String(r.requestId).startsWith('LEGACY-'));
    out.total = all.length;
    for (const row of all.slice(offset, offset + limit)) await (async () => {
      out.done++;
      let c; try { c = await peak.getClassifications(null, 101, row.peakQtNo); } catch (e) { out.errors++; out.log.push(`${row.peakQtNo}: ${String(e.message).slice(0, 80)}`); return; }
      if (!c || !Object.keys(c).length) { out.notFound++; return; }
      const f = {};
      if (json(c) !== (row.classPicks || '')) f.classPicks = json(c);
      const seg = segOf(c, row.segment); if (seg && seg !== row.segment) f.segment = seg;
      const who = await sellerOf(c, pre);
      if (who && who.email !== String(row.requestedBy || '').toLowerCase()) { f.requestedBy = who.email; f.salesName = who.name; }
      if (Object.keys(f).length) { await hub.updateRow('Requests', row._row, f); out.changed++; out.log.push(`${row.peakQtNo}: ${Object.keys(f).join(',')}`); }
    })();
    return out;
  }
  const [invs, ivreqs] = await Promise.all([hub.readTable('Invoices'), hub.readTable('InvoiceRequests')]);
  const all = invs.filter((a) => String(a.ivRequestId).startsWith('LEGACY-') && /2026$/.test(String(a.issueDate || '').trim()));
  out.total = all.length;
  for (const a of all.slice(offset, offset + limit)) await (async () => {
    out.done++;
    let c; try { c = await peak.getClassifications(null, 102, a.ivNo); } catch (e) { out.errors++; out.log.push(`${a.ivNo}: ${String(e.message).slice(0, 80)}`); return; }
    if (!c || !Object.keys(c).length) { out.notFound++; return; }
    const f = {};
    if (json(c) !== (a.classPicks || '')) f.classPicks = json(c);
    const seg = segOf(c, a.segment); if (seg && seg !== a.segment) f.segment = seg;
    const who = await sellerOf(c, pre);
    if (who && who.email !== String(a.salesEmail || '').toLowerCase()) {
      f.salesEmail = who.email; f.salesName = who.name;
      const r = ivreqs.find((x) => x.ivRequestId === a.ivRequestId);
      if (r) await hub.updateRow('InvoiceRequests', r._row, { requestedBy: who.email, salesName: who.name });
    }
    if (Object.keys(f).length) { await hub.updateRow('Invoices', a._row, f); out.changed++; out.log.push(`${a.ivNo}: ${Object.keys(f).join(',')}`); }
  })();
  return out;
}

// A seller got their Sales Performance code after the imported INVs were matched: the INVs PEAK files under that
// code (classification already stored, no PEAK read) move to that seller.
async function remapSeller(email, code) {
  email = String(email || '').toLowerCase(); code = String(code || '').trim();
  if (!email || !code) return [];
  const [invs, ivreqs, users] = await Promise.all([hub.readTable('Invoices'), hub.readTable('InvoiceRequests'), hub.readTable('Users')]);
  const u = users.find((x) => String(x.email).toLowerCase() === email);
  const name = (u && u.name) || email;
  const moved = [];
  for (const a of invs) {
    if (!String(a.ivRequestId || '').startsWith('LEGACY-') || String(a.salesEmail || '').toLowerCase() === email) continue;
    let c; try { c = JSON.parse(a.classPicks || '{}'); } catch { continue; }
    if (c.G014 !== code) continue;
    await hub.updateRow('Invoices', a._row, { salesEmail: email, salesName: name });
    const r = ivreqs.find((x) => x.ivRequestId === a.ivRequestId);
    if (r) await hub.updateRow('InvoiceRequests', r._row, { requestedBy: email, salesName: name });
    moved.push(a.ivNo);
  }
  if (moved.length) await hub.log('users', 'seller_remap', code, `${email} · ${moved.length} INV: ${moved.join(', ')}`.slice(0, 480)).catch(() => {});
  return moved;
}

module.exports = { remapSeller, reclassLegacy, syncInvoice, syncReceipt, syncQuotationClasses, syncQuotationContact, addFromPeak, addQtFromPeak, qtBilled, same, isApproved, isVoid, _test: { dmyOf, dayMs, coreName, segOf } };
