'use strict';
// Verdicts accounting keeps on the stored PEAK invoice report (PeakInvoices tab, column L "review"), and PEAK API rows
// for INVs the uploaded report missed. Read by the data check (/recon) and the sales page.
const ar = require('./ar');
const round2 = (n) => Math.round(n * 100) / 100;
const up = (v) => String(v || '').trim().toUpperCase();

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

module.exports = { isVoided, voidedList, isBookNote, hidden, bookNotes, apiRow };
