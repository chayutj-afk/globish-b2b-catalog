// PEAK INVs and credit notes → tab PeakHistory (S1/S4): the history the deal type rule reads (lib/dealtype.js).
// Reads PEAK only (list + contact reads); writes only the app's own tabs. One call covers at most 31 days (the
// Vercel time limit), so a backfill from 01/07/2024 is run month by month.
const hub = require('./hub');
const peak = require('./peak');

const HISTORY_FROM = '2024-07-01';
const num = (x) => { const n = Number(String(x ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const up = (s) => String(s || '').trim().toUpperCase();
const digits = (s) => String(s || '').replace(/\D/g, '');
const dmyOf = (ymd) => { const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(ymd || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const isVoid = (d) => Number(d.isVoid) === 1 || /void/i.test(d.status || '');
const statusOf = (d) => (isVoid(d) ? 'Voided' : String(d.status || '').trim());
const bad = (m) => Object.assign(new Error(m), { status: 400 });

// Pre-VAT of a PEAK document: preTaxAmount, else net − VAT.
const preOf = (d) => r2(d.preTaxAmount !== undefined && d.preTaxAmount !== null && d.preTaxAmount !== '' ? num(d.preTaxAmount) : num(d.netAmount) - num(d.vatAmount));
// Tag text of a PEAK document (tags as strings or { name }); the CRM opportunity ID is looked for in it and the remark.
function tagOf(d) {
  const t = d.tags || d.tag || d.tagList || [];
  return (Array.isArray(t) ? t : [t]).map((x) => (x && typeof x === 'object' ? x.name || x.tagName || x.code || '' : x)).filter(Boolean).join(', ').slice(0, 300);
}
const taxOfDoc = (d) => digits(d.taxNumber || d.contactTaxNumber || d.taxId || (d.contact && d.contact.taxNumber));
// Only a company's tax ID (13 digits starting with 0) is kept: a person's ID card number is not copied out of PEAK
// (HR Desk / PDPA). Those documents keep their PEAK contact code, which the deal type rule then uses as the customer.
const company = (t) => (t.length === 13 && t[0] === '0' ? t : '');

function rowOf(kind, d, { tax, from, at }) {
  const dealtype = require('./dealtype');
  const tag = tagOf(d);
  const kept = company(tax);
  const base = { kind, issueDate: dmyOf(d.issuedDate), taxId: kept, contactCode: up(d.contactCode), preVat: preOf(d), status: statusOf(d),
    tag, opportunityId: dealtype.oppOf([tag, d.remark || '', d.reference || '']), taxIdFrom: kept ? from : tax === 'personal' || tax.length === 13 ? 'personal' : from === 'contact-error' ? from : 'none', syncedAt: at };
  if (kind === 'INV') return { ...base, peakIvId: d.id, ivNo: up(d.code), qtNo: up(d.referenceCode || ''), peakCnId: '', cnNo: '' };
  // The INV a credit note credits: by id when PEAK gives it, else its number.
  return { ...base, peakCnId: d.id, cnNo: up(d.code), peakIvId: d.invoiceId || d.transactionId || d.referenceId || '', ivNo: up(d.invoiceCode || d.transactionCode || d.referenceCode || d.reference || ''), qtNo: '' };
}

const ymd = (s) => String(s || '').replace(/-/g, '');
function checkRange(from, to) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw bad('ช่วงวันที่ไม่ถูกต้อง (YYYY-MM-DD ถึง YYYY-MM-DD)');
  if (from < HISTORY_FROM) throw bad(`เริ่มได้ตั้งแต่ ${HISTORY_FROM}`);
  if ((Date.parse(to) - Date.parse(from)) / 86400e3 > 30) throw bad('ครั้งละไม่เกิน 31 วัน (ดึงทีละเดือน)');
}

// Pull INVs and credit notes issued from..to (yyyy-mm-dd) and bring PeakHistory in line. dryRun: read PEAK, write nothing.
async function pull(from, to, { dryRun = false } = {}) {
  checkRange(from, to);
  const at = hub.sheetDateTime();
  const [invs, cns, have] = await Promise.all([peak.listInvoices(ymd(from), ymd(to)), peak.listCreditNotes(ymd(from), ymd(to)), hub.readTable('PeakHistory').catch(() => [])]);
  // Tax ID by PEAK contact code: from rows already pulled, else one contact read per code (S1: missing → the contact's).
  // A contact already read (with or without a tax ID, or a person's) is not read again: each read is one call of the
  // PEAK quota. Only a read that failed is tried again on the next pull.
  const taxByCode = new Map();
  for (const h of have) if (h.contactCode && (h.taxIdFrom === 'contact' || ((h.taxIdFrom === 'none' || h.taxIdFrom === 'personal') && !h.taxId))) {
    if (!taxByCode.has(up(h.contactCode)) || h.taxId) taxByCode.set(up(h.contactCode), h.taxIdFrom === 'personal' ? 'personal' : digits(h.taxId));
  }
  const need = [...new Set([...invs, ...cns].filter((d) => taxOfDoc(d).length !== 13 && d.contactCode && !taxByCode.has(up(d.contactCode))).map((d) => up(d.contactCode)))];
  let contactErrors = 0;
  const failed = new Set();
  await Promise.all(need.map(async (code) => {
    try { const c = await peak.getContactByCode(code); const t = digits(c && c.taxNumber); taxByCode.set(code, t.length === 13 && !company(t) ? 'personal' : t); } catch (e) { contactErrors++; failed.add(code); }
  }));
  const rows = [];
  for (const [kind, list] of [['INV', invs], ['CN', cns]]) {
    for (const d of list) {
      const own = taxOfDoc(d);
      const viaContact = taxByCode.get(up(d.contactCode)) || '';
      const tax = own.length === 13 ? own : viaContact;
      rows.push(rowOf(kind, d, { tax, from: own.length === 13 ? 'doc' : failed.has(up(d.contactCode)) ? 'contact-error' : 'contact', at }));
    }
  }
  const key = (r) => `${r.kind}|${r.kind === 'INV' ? r.peakIvId : r.peakCnId}`;
  const byKey = new Map(have.map((h) => [key(h), h]));
  const add = [];
  let updated = 0;
  const cmp = ['peakIvId', 'ivNo', 'issueDate', 'taxId', 'contactCode', 'preVat', 'status', 'qtNo', 'tag', 'opportunityId', 'cnNo', 'taxIdFrom'];
  for (const r of rows) {
    const old = byKey.get(key(r));
    if (!old) { add.push(r); byKey.set(key(r), r); continue; }
    if (cmp.some((k) => String(old[k] ?? '') !== String(r[k] ?? ''))) { if (!dryRun) await hub.updateRow('PeakHistory', old._row, r); Object.assign(old, r); updated++; }
  }
  if (add.length && !dryRun) await hub.appendRows('PeakHistory', add);
  const out = { from, to, read: { inv: invs.length, cn: cns.length }, added: add.length, updated, contactReads: need.length, contactErrors,
    noTaxId: rows.filter((r) => r.kind === 'INV' && !r.taxId).map((r) => r.ivNo), months: summary([...byKey.values()], from, to), dryRun: !!dryRun };
  if (!dryRun) await hub.log('peakhistory', 'history_pull', `${from}..${to}`, `INV ${invs.length} · CN ${cns.length} · +${add.length} ~${updated}`).catch(() => {});
  // Rows already computed follow the new history (a void, a credit note, an older INV now known).
  if (!dryRun && (add.length || updated)) out.dealType = await require('./dealtype').after('history_pull');
  return out;
}

// Per month: count and pre-VAT of approved INVs and credit notes (S1 acceptance: equal to PEAK's own list).
function summary(history, from = HISTORY_FROM, to = '9999-12-31') {
  const dealtype = require('./dealtype');
  const lo = dealtype.dayMs(from), hi = dealtype.dayMs(to);
  const ok = (s) => !!String(s || '').trim() && !/void|cancel|draft|await/i.test(String(s));
  const m = new Map();
  for (const h of history) {
    const ms = dealtype.dayMs(h.issueDate);
    if (ms === null || ms < lo || ms > hi) continue;
    const k = h.issueDate.slice(6, 10) + '-' + h.issueDate.slice(3, 5);
    if (!m.has(k)) m.set(k, { month: k, inv: 0, invPreVat: 0, cn: 0, cnPreVat: 0, voidOrDraft: 0 });
    const x = m.get(k);
    if (!ok(h.status)) { x.voidOrDraft++; continue; }
    if (h.kind === 'INV') { x.inv++; x.invPreVat = r2(x.invPreVat + num(h.preVat)); } else { x.cn++; x.cnPreVat = r2(x.cnPreVat + num(h.preVat)); }
  }
  return [...m.values()].sort((a, b) => (a.month < b.month ? -1 : 1));
}

// S1 acceptance check on what is stored: months covered, and the B2B tax IDs of H2 rows without 2 years of history.
async function coverage({ from = '2026-07-01', to = '2026-12-31' } = {}) {
  const dealtype = require('./dealtype');
  const [history, invoices, log] = await Promise.all([hub.readTable('PeakHistory').catch(() => []), hub.readTable('Invoices'), hub.readTable('SyncLog').catch(() => [])]);
  const months = summary(history);
  // A month counts as pulled when it has documents, or a pull covered all of it (a month with no INV at all).
  const have = new Set(months.map((x) => x.month));
  for (const l of log) {
    const m = l.event === 'history_pull' && /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(String(l.reference || ''));
    if (!m) continue;
    for (let d = new Date(m[1].slice(0, 8) + '01T00:00:00Z'); d.toISOString().slice(0, 10) <= m[2]; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
      const k = d.toISOString().slice(0, 7), end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
      if (m[1] <= k + '-01' && m[2] >= end) have.add(k);
    }
  }
  const lo = dealtype.dayMs(from), hi = dealtype.dayMs(to);
  const gaps = [];
  for (const r of invoices) {
    const ms = dealtype.dayMs(r.issueDate);
    if (!r.ivNo || !dealtype.applies(r.segment) || ms === null || ms < lo || ms > hi) continue;
    // Two years back from the INV's month: every month must have been pulled (an empty month still shows if pulled with 0).
    const t = new Date(dealtype.twoYearsBefore(ms));
    const start = Math.max(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1), Date.UTC(2024, 6, 1));
    const miss = [];
    for (let d = new Date(start); d.getTime() <= ms; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
      const k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      if (!have.has(k)) miss.push(k);
    }
    if (miss.length) gaps.push({ ivNo: r.ivNo, missingMonths: miss.length, first: miss[0], last: miss[miss.length - 1] });
  }
  // R1: Invoices rows of the range (every segment and source) with no 13-digit tax ID; each carries taxIdMissing and
  // keys on its PEAK contact code. withoutFlag is the acceptance count (always 0: the flag is read from the row).
  const blank = invoices.filter((r) => { const ms = dealtype.dayMs(r.issueDate); return r.ivNo && ms !== null && ms >= lo && ms <= hi && !/^\d{13}$/.test(String(r.taxId || '').replace(/[\s-]/g, '')); });
  const taxIdMissing = { rows: blank.length, withoutFlag: blank.filter((r) => !dealtype.taxIdMissing(r)).length, withoutContactCode: blank.filter((r) => !String(r.clientCode || '').trim()).length,
    ivNos: blank.slice(0, 50).map((r) => r.ivNo) };
  return { rows: history.length, months, h2RowsWithoutFullHistory: gaps.length, gaps: gaps.slice(0, 50), taxIdMissing };
}

module.exports = { HISTORY_FROM, pull, summary, coverage, rowOf, _test: { tagOf, preOf, statusOf } };
