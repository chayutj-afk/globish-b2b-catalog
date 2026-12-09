'use strict';
// PEAK's quotation and invoice reports (Excel exports uploaded on the "ตรวจข้อมูล" page) → rows of the
// PeakQuotes / PeakInvoices tabs. Read by the sales pipeline (Epic 5) and the data check (Epic 4).
const ar = require('../documents/ar');
const { up, round2 } = require('../sales/salespipe');

const DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const QO = /QO-\d{6,}/i;
const numIn = (v) => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const txt = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// One row of PEAK's report, as the page read it from the Excel file → a row of the tab. Throws on a row that is not
// a document (the page only sends rows with a document number).
function reportRow(kind, r, at) {
  const no = up(r.no);
  if (!/^[A-Z]{1,4}-?\d{6,}$/.test(no)) throw new Error(`เลขที่เอกสารไม่ถูกต้อง: ${txt(r.no, 30)}`);
  if (!DATE.test(String(r.issue || ''))) throw new Error(`${no}: วันที่ออกไม่ถูกต้อง (${txt(r.issue, 20)})`);
  const preVat = round2(numIn(r.novat) + numIn(r.vat0) + numIn(r.vat7));
  const base = { issueDate: r.issue, status: txt(r.status, 30), company: txt(r.company, 200), taxId: txt(r.taxId, 20), product: txt(r.product, 120), preVat, total: round2(numIn(r.total)), importedAt: at };
  if (kind === 'qt') return { qtNo: no, ...base, validUntil: DATE.test(String(r.until || '')) ? r.until : '', branch: txt(r.branch, 10), ref: txt(r.ref, 60) };
  const q = QO.exec(`${r.ref || ''} ${r.sysRef || ''}`);
  return { ivNo: no, ...base, dueDate: DATE.test(String(r.until || '')) ? r.until : '', qtNo: q ? up(q[0]) : '' };
}

// New upload over what the tab holds: a document in the upload replaces the stored one, the others stay (an upload
// of one year does not drop the other year). Newest first.
function mergeReport(kind, existing, incoming) {
  const key = kind === 'qt' ? 'qtNo' : 'ivNo';
  const m = new Map(existing.filter((r) => r[key]).map((r) => [up(r[key]), r]));
  let added = 0, updated = 0;
  // What accounting set on the data-check card survives a new upload: the verdict, and a QT link PEAK does not have.
  for (const r of incoming) {
    const old = m.get(r[key]);
    if (old) updated++; else added++;
    m.set(r[key], old ? { ...r, review: old.review || '', ...(kind === 'inv' && !r.qtNo && old.qtNo ? { qtNo: old.qtNo } : {}) } : r);
  }
  const rows = [...m.values()].sort((a, b) => (ar.parseDate(b.issueDate) || 0) - (ar.parseDate(a.issueDate) || 0) || up(b[key]).localeCompare(up(a[key])));
  return { rows, added, updated };
}

// When each report was last uploaded and what it covers (shown on the page).
function reportInfo(rows, key) {
  const live = rows.filter((r) => r[key]);
  if (!live.length) return null;
  const ms = live.map((r) => ar.parseDate(r.issueDate)).filter((x) => x !== null);
  const at = live.map((r) => String(r.importedAt || '')).sort((a, b) => (ar.parseDate(b) || 0) - (ar.parseDate(a) || 0) || b.localeCompare(a))[0] || '';
  return { count: live.length, from: ms.length ? ar.fmt(Math.min(...ms)) : '', to: ms.length ? ar.fmt(Math.max(...ms)) : '', at };
}

// Accounting marked the INV as cancelled in PEAK (review "void|who|at|note"). PEAK's API can still call such an INV a
// Draft, so the mark is accounting's word, kept on the row: it survives a new upload, and the INV leaves every figure.
const isVoided = (r) => /^void\|/.test(String(r.review || ''));
const voidedList = (pi) => pi.filter((r) => r.ivNo && isVoided(r)).map((r) => ({ ivNo: up(r.ivNo), company: r.company, date: r.issueDate, preVat: round2(ar.num(r.preVat)),
  note: String(r.review).split('|').slice(1).join(' · ') }));

// Accounting looked at an INV that is in the AR book but not in PEAK and nothing has to change (review "book|who|at|note").
// Kept as a stub row on the tab so it survives a new upload; the stub is not a PEAK document and is left out of every figure.
const isBookNote = (r) => /^book\|/.test(String(r.review || ''));
const hidden = (r) => isVoided(r) || isBookNote(r);
const bookNotes = (pi) => pi.filter((r) => r.ivNo && isBookNote(r)).map((r) => ({ ivNo: up(r.ivNo), company: r.company, date: r.issueDate,
  note: 'ไม่อยู่ใน PEAK · ' + String(r.review).split('|').slice(1).join(' · ') }));
// PEAK's API invoice → a row of the tab, for an INV the uploaded report missed (exported before it was approved).
const dmy = (v) => { const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(v || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
function apiRow(iv, a, at, today) {
  const paid = ar.num(iv.paymentAmount) > 0 && ar.num(iv.remainAmount) <= 0.009, due = ar.parseDate(dmy(iv.dueDate));
  return { ivNo: up(iv.code), issueDate: dmy(iv.issuedDate), dueDate: dmy(iv.dueDate), status: paid ? 'รับชำระแล้ว' : due !== null && due < today ? 'เกินเวลารับชำระ' : 'รอชำระ',
    company: (a && a.company) || '', taxId: (a && a.taxId) || '', qtNo: (a && a.qtNo) || '', product: 'จาก PEAK API (ไม่อยู่ในรายงานที่อัปโหลด)',
    preVat: round2(ar.num(iv.preTaxAmount)), total: round2(ar.num(iv.netAmount)), importedAt: at, review: '' };
}

module.exports = { reportRow, mergeReport, reportInfo, isVoided, voidedList, isBookNote, hidden, bookNotes, apiRow };
