// PEAK INVs and credit notes → table PeakHistory (S1/S4): the history the deal type rule reads (lib/dealtype.js).
// Kept in the database only (hub.DB_ONLY): never copied to the shared Google Sheet.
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

// Pull INVs and credit notes issued from..to (yyyy-mm-dd) and bring PeakHistory in line. dryRun: read PEAK, store
// nothing. A dry run makes the SAME PEAK calls as a real one (list pages + contact reads), so it uses the same quota;
// out.peakCalls is the number of requests really sent, in both. Each run, failed ones too, leaves it in SyncLog.
async function pull(from, to, { dryRun = false } = {}) {
  checkRange(from, to);
  if (!hub.stores('PeakHistory')) throw Object.assign(new Error('ประวัติ PEAK เก็บในฐานข้อมูลเท่านั้น (HUB_MODE=pg)'), { status: 409 });
  // Read first, and never as "empty" when the read fails: that would add every document a second time. No PEAK call yet.
  const have = await hub.readTable('PeakHistory');
  const { value: out, error, calls } = await peak.meter(() => pullRange(from, to, have, dryRun));
  const note = (event, detail) => hub.log('peakhistory', event, `${from}..${to}`, `${detail} · PEAK ${calls} calls`).catch(() => {});
  if (error) {
    await note('history_pull_failed', `${dryRun ? 'dry run · ' : ''}${String(error.message).slice(0, 200)}`);
    error.message = `${error.message} (ใช้โควตา PEAK ไปแล้ว ${calls} ครั้ง)`;
    throw error;
  }
  out.peakCalls = calls;
  out.quotaNote = `ใช้โควตา PEAK จริง ${calls} ครั้ง${dryRun ? ' (dry run ใช้โควตาเท่ากับดึงจริง)' : ''}`;
  const what = `INV ${out.read.inv} · CN ${out.read.cn} · +${out.added} ~${out.updated}`;
  // coverage() counts only history_pull as days fully pulled: a truncated or dry run must never carry that name.
  await note(out.truncated ? 'history_pull_truncated' : dryRun ? 'history_dryrun' : 'history_pull', what);
  // Rows already computed follow the new history (a void, a credit note, an older INV now known).
  if (!dryRun && (out.added || out.updated)) out.dealType = await require('./dealtype').after('history_pull');
  return out;
}

async function pullRange(from, to, have, dryRun) {
  const at = hub.sheetDateTime();
  // The two lists run side by side. When one fails, the other is told to stop (no further page or retry) and both are
  // waited for before the error goes up: nothing is sent after the calls are counted, and no quota goes to a lost pull.
  const stop = new AbortController();
  let failure = null;
  const side = (p) => p.catch((e) => { failure = failure || e; stop.abort(); });
  const [li, lc] = await Promise.all([peak.listInvoices, peak.listCreditNotes].map((list) => side(list(ymd(from), ymd(to), { signal: stop.signal }))));
  if (failure) throw failure;
  const invs = li.docs, cns = lc.docs;
  // A list cut at the page cap is not the whole range: store nothing (half a month would give wrong deal types) and
  // spend no contact reads. The caller pulls shorter ranges instead.
  if (li.truncated || lc.truncated) {
    return { from, to, read: { inv: invs.length, cn: cns.length }, truncated: true, added: 0, updated: 0, contactReads: 0, contactErrors: 0, noTaxId: [], months: [], dryRun: !!dryRun,
      message: `ข้อมูลเกิน ${peak.LIST_MAX_PAGES} หน้าของ PEAK ยังไม่ได้บันทึกอะไร แบ่งช่วงวันที่ให้สั้นลงแล้วดึงใหม่` };
  }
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
  // Two pulls at once can leave a document twice: every copy is kept in line, so a void never misses one.
  const byKey = new Map();
  for (const h of have) byKey.set(key(h), [...(byKey.get(key(h)) || []), h]);
  const add = [];
  let updated = 0;
  const cmp = ['peakIvId', 'ivNo', 'issueDate', 'taxId', 'contactCode', 'preVat', 'status', 'qtNo', 'tag', 'opportunityId', 'cnNo', 'taxIdFrom'];
  for (const r of rows) {
    const olds = byKey.get(key(r));
    if (!olds) { add.push(r); byKey.set(key(r), [r]); continue; }
    let moved = false;
    for (const old of olds) if (cmp.some((k) => String(old[k] ?? '') !== String(r[k] ?? ''))) { if (!dryRun) await hub.updateRow('PeakHistory', old._row, r); Object.assign(old, r); moved = true; }
    if (moved) updated++;
  }
  if (add.length && !dryRun) await hub.appendRows('PeakHistory', add);
  return { from, to, read: { inv: invs.length, cn: cns.length }, truncated: false, added: add.length, updated, contactReads: need.length, contactErrors,
    noTaxId: rows.filter((r) => r.kind === 'INV' && !r.taxId).map((r) => r.ivNo), months: summary([...byKey.values()].map((x) => x[0]), from, to), dryRun: !!dryRun };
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
  const [history, invoices, log] = await Promise.all([hub.readTable('PeakHistory'), hub.readTable('Invoices'), hub.readTable('SyncLog').catch(() => [])]);
  const months = summary(history);
  // Days covered by complete pulls. Having some documents is not enough: a month pulled by half, or cut at the page
  // cap, must still show as missing (a long month is pulled in shorter ranges, so whole months are not asked for).
  const have = new Set();
  for (const l of log) {
    const m = l.event === 'history_pull' && /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(String(l.reference || ''));
    if (!m) continue;
    for (let t = Date.parse(m[1]); t <= Date.parse(m[2]); t += 86400e3) have.add(t);
  }
  const lo = dealtype.dayMs(from), hi = dealtype.dayMs(to);
  const gaps = [];
  for (const r of invoices) {
    const ms = dealtype.dayMs(r.issueDate);
    if (!r.ivNo || !dealtype.applies(r.segment) || ms === null || ms < lo || ms > hi) continue;
    // From two years back (its whole month) to the INV's own day: every day must be in a complete pull.
    const t = new Date(dealtype.twoYearsBefore(ms));
    const start = Math.max(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1), Date.UTC(2024, 6, 1));
    const miss = [];
    for (let d = new Date(start); d.getTime() <= ms; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
      const k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const last = Math.min(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0), ms);
      for (let t = d.getTime(); t <= last; t += 86400e3) if (!have.has(t)) { miss.push(k); break; }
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
