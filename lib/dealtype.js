// B2B / B2S deal type from PEAK (REQ-B2B-Revenue-DealType v3). PEAK is the record for an INV's value and its deal type.
//
// Rule, per customer (13-digit tax ID; no tax ID → PEAK contact code, flagged "contactCode"):
//   the deal's first INV has no earlier qualifying INV of the same customer          → New Logo            (new-taxid)
//   the latest earlier qualifying INV is on or after the same day two years before    → Recurring/Expansion (within-2y)
//   the latest earlier qualifying INV is older than that                              → New Logo            (lapsed-2y)
// Qualifying INV: approved in PEAK (not Draft / awaiting approval), not void (app: Active, not Cancelled / Replaced),
// pre-VAT > 0, not fully credited by approved credit notes.
// Deal (dealKey): the QT number, else the CRM opportunity ID (PEAK tag, or the request the INV came from), else the
// INV's own PEAK id (flagged "peakIvId"). Every INV of a deal takes the type of the deal's first qualifying INV, and
// INVs of the same deal are never history for it. A deal is per customer: a QT number PEAK reused for another
// customer is another deal.
// "Earlier" = issued strictly before the deal's first INV (another deal issued the same day is not history).
// History = PeakHistory (PEAK INVs and credit notes from 01/07/2024, lib/peakhistory.js) + the AR book (Invoices),
// one document per PEAK INV id (PEAK reuses a voided INV's number, so the number is never the key).
// Only the customer groups in DEALTYPE_SEGMENTS (default B2B and B2S; never B2C unless named there) get a deal
// type; other rows are left as they are, but their INVs still count as the customer's history.
//
// compute() and preview() are pure. refresh() writes the result onto Invoices rows (never to PEAK).

const NEW = 'New Logo', REC = 'Recurring/Expansion';
const TYPES = [NEW, REC];
const BASIS = ['new-taxid', 'within-2y', 'lapsed-2y'];

const num = (x) => { const n = Number(String(x ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const up = (s) => String(s || '').trim().toUpperCase();
const digits = (s) => String(s || '').replace(/\D/g, '');

// Strict date (UTC midnight ms): dd/mm/yyyy[ …], yyyy-mm-dd, yyyymmdd, 2-digit and Buddhist years. A day that does
// not exist (31/02) is null, as in the read-only KPI view (S0, kpi.to_date_dmy).
function dayMs(s) {
  s = String(s || '').trim();
  let r, d, m, y;
  if ((r = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)) || (r = /^(\d{4})(\d{2})(\d{2})$/.exec(s))) [y, m, d] = [+r[1], +r[2], +r[3]];
  else if ((r = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?!\d)/.exec(s))) [d, m, y] = [+r[1], +r[2], +r[3]];
  else return null;
  if (y < 100) y += 2000;
  if (y > 2400) y -= 543;
  const ms = Date.UTC(y, m - 1, d), t = new Date(ms);
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? ms : null;
}
const fmt = (ms) => { if (ms === null || ms === undefined) return ''; const t = new Date(ms); const p = (x) => String(x).padStart(2, '0'); return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()}`; };
// The same calendar day two years earlier (29/02 → 01/03 two years before, the day after 28/02).
const twoYearsBefore = (ms) => { const t = new Date(ms); return Date.UTC(t.getUTCFullYear() - 2, t.getUTCMonth(), t.getUTCDate()); };

// Customer groups that get a deal type. One env var, comma separated; leave it unset for the agreed groups.
function segments() { return String(process.env.DEALTYPE_SEGMENTS || 'B2B,B2S').split(',').map((s) => s.trim()).filter(Boolean); }
const applies = (seg) => segments().some((s) => s.toLowerCase() === String(seg || '').trim().toLowerCase());

// Values stored before v3 still read: Retention (and ERPNext's Recurring / Expansion) → Recurring/Expansion; Others → none.
function label(v) {
  const s = String(v || '').trim().toLowerCase();
  if (s === 'new logo' || s === 'newlogo') return NEW;
  if (['recurring/expansion', 'retention', 'recurring', 'expansion'].includes(s)) return REC;
  return '';
}

// PEAK states that make an INV a sale: anything but void, draft and waiting for approval.
const voidish = (s) => /void|cancel/i.test(String(s || ''));
const company = (t) => (t && t.length === 13 && t[0] === '0' ? t : '');
// R1: an Invoices row (any segment, any source) with no 13-digit tax ID. Worked out from the row on every read, so a
// blank tax ID can never be without it; the deal type then keys on the PEAK contact code (keyFallback contactCode).
const taxIdMissing = (row) => digits(row && row.taxId).length !== 13;
// A company name with the legal words and punctuation taken out, to spot one company under several tax IDs.
const nameKey = (s) => String(s || '').toLowerCase().replace(/\(?มหาชน\)?|บริษัท|จำกัด|ห้างหุ้นส่วน|สาขา.*$|co\.?,?\s*ltd\.?|company|limited|public|plc|inc\.?|\(thailand\)|thailand|[^a-z0-9ก-๙]/g, '');
const approvedish = (s) => !!String(s || '').trim() && !voidish(s) && !/draft|await/i.test(String(s || ''));

// The CRM opportunity ID in a PEAK tag / text (first one), or ''.
function oppOf(v) {
  const { OPP_RE } = require('./crm');
  const parts = (Array.isArray(v) ? v : [v]).flatMap((x) => (x && typeof x === 'object' ? [x.name, x.tagName, x.code, x.value] : [x]));
  for (const p of parts) for (const t of String(p || '').toUpperCase().split(/[\s,;|]+/)) if (OPP_RE.test(t)) return t;
  return '';
}
function firstOpp(v) { try { return require('./crm').oppList(v)[0] || ''; } catch { return oppOf(v); } }

// Pre-VAT credited per PEAK INV id (and per INV number for a credit note that names no id), approved credit notes only.
function credits(history) {
  const byId = new Map(), byNo = new Map(), seen = new Set();
  for (const c of history) {
    if (c.kind !== 'CN' || !approvedish(c.status)) continue;
    // The same credit note twice (two pulls at once) counts once.
    const k = c.peakCnId || up(c.cnNo);
    if (k && seen.has(k)) continue;
    if (k) seen.add(k);
    if (c.peakIvId) byId.set(c.peakIvId, r2((byId.get(c.peakIvId) || 0) + num(c.preVat)));
    else if (c.ivNo) byNo.set(up(c.ivNo), r2((byNo.get(up(c.ivNo)) || 0) + num(c.preVat)));
  }
  return (id, no) => r2((id ? byId.get(id) || 0 : 0) + (byNo.get(up(no)) || 0));
}

// One document per PEAK INV: PEAK's copy (PeakHistory) for its value, date, status and tax ID; the AR row for the
// app's own state (cancelled / replaced), QT number and request. Rows imported before the app have no PEAK id: they
// meet PEAK's copy by number + issue date, else stand alone.
function documents({ invoices = [], history = [], requests = [] }) {
  const reqOpp = new Map(requests.filter((q) => q.requestId).map((q) => [q.requestId, firstOpp(q.opportunityId)]));
  const credited = credits(history);
  const docs = new Map(), rowDoc = new Map();
  const byNoDate = new Map();
  for (const h of history) {
    if (h.kind !== 'INV' || !h.peakIvId || docs.has(h.peakIvId)) continue;
    const d = { id: h.peakIvId, peakIvId: h.peakIvId, ivNo: up(h.ivNo), issue: dayMs(h.issueDate), peakTaxId: digits(h.taxId), taxId: digits(h.taxId),
      contactCode: up(h.contactCode), preVat: num(h.preVat), peakStatus: String(h.status || ''), qtNo: up(h.qtNo), opp: oppOf(h.opportunityId || h.tag), rows: [] };
    docs.set(d.id, d);
    byNoDate.set(`${d.ivNo}|${d.issue}`, d);
  }
  for (const row of invoices) {
    if (!row.ivNo) continue;
    let d = (row.peakIvId && docs.get(row.peakIvId)) || (!row.peakIvId && byNoDate.get(`${up(row.ivNo)}|${dayMs(row.issueDate)}`));
    if (!d) {
      const id = row.peakIvId || `no:${up(row.ivNo)}|${up(row.issueDate)}`;
      d = docs.get(id);
      if (!d) {
        d = { id, peakIvId: row.peakIvId || '', ivNo: up(row.ivNo), issue: dayMs(row.issueDate), peakTaxId: '', taxId: '', contactCode: '', preVat: num(row.preVat), peakStatus: '', qtNo: '', opp: '', rows: [] };
        docs.set(id, d);
      }
    }
    d.rows.push(row);
    rowDoc.set(row, d);
    // PEAK's own copy wins for value, date and tax ID; the AR row fills what PEAK's copy does not have.
    if (!d.taxId && digits(row.taxId).length === 13) d.taxId = digits(row.taxId);
    if (!d.contactCode) d.contactCode = up(row.clientCode);
    // The app's QT number wins over PEAK's reference field (which may hold a PO number); PEAK's only fills a gap.
    if (row.qtNo) d.qtNo = up(row.qtNo);
    if (!d.opp) d.opp = reqOpp.get(row.requestId) || '';
  }
  for (const d of docs.values()) {
    const live = d.rows.filter((r) => !['Cancelled', 'Replaced'].includes(r.docStatus));
    // Void: PEAK says so, or every AR row of it is cancelled / replaced. Approved: PEAK says so, or (no PEAK copy) an Active AR row.
    d.void = voidish(d.peakStatus) || (d.rows.length > 0 && !live.length);
    d.approved = d.peakStatus ? approvedish(d.peakStatus) : live.some((r) => r.docStatus === 'Active');
    d.credited = credited(d.peakIvId, d.ivNo);
    d.fullyCredited = d.preVat > 0 && d.credited >= d.preVat - 0.005;
    d.qualifies = !d.void && d.approved && d.preVat > 0 && !d.fullyCredited && d.issue !== null;
    // The customer is the company tax ID (13 digits starting with 0). A person's ID (not kept in PeakHistory) or no
    // tax ID → the PEAK contact code, flagged.
    const tax = company(d.taxId);
    d.fallback = [];
    if (tax) d.who = 'tax:' + tax;
    else { d.who = d.contactCode ? 'code:' + d.contactCode : 'doc:' + d.id; d.fallback.push('contactCode'); }
    if (d.qtNo) d.dealKey = d.qtNo;
    else if (d.opp) d.dealKey = d.opp;
    else { d.dealKey = d.peakIvId || d.ivNo; d.fallback.push('peakIvId'); }
    d.group = `${d.who}|${d.dealKey}`;
  }
  docs.rowDoc = rowDoc;
  return docs;
}

const earlier = (a, b) => (a.issue - b.issue) || (a.ivNo < b.ivNo ? -1 : a.ivNo > b.ivNo ? 1 : 0);

// The deal type of every document: Map doc.id → { dealType, dealTypeBasis, priorIvNo, priorIssueDate, dealKey, keyFallback, … }.
function compute(input) {
  const docs = documents(input);
  const groups = new Map(), byWho = new Map();
  for (const d of docs.values()) {
    if (!groups.has(d.group)) groups.set(d.group, []);
    groups.get(d.group).push(d);
    if (d.qualifies) { if (!byWho.has(d.who)) byWho.set(d.who, []); byWho.get(d.who).push(d); }
  }
  const out = new Map();
  // R5: the same rule on this INV alone (no deal grouping: an earlier INV of the same deal counts as a purchase), so the
  // per-INV and per-deal results can be put side by side and every difference traced to its INV.
  const byInvoice = (d) => {
    if (d.issue === null) return { invoiceDealType: '', invoiceDealTypeBasis: '', invoicePriorIvNo: '' };
    const prior = (byWho.get(d.who) || []).filter((x) => x.id !== d.id && x.issue < d.issue).sort(earlier).pop() || null;
    const basis = !prior ? 'new-taxid' : prior.issue >= twoYearsBefore(d.issue) ? 'within-2y' : 'lapsed-2y';
    return { invoiceDealType: basis === 'within-2y' ? REC : NEW, invoiceDealTypeBasis: basis, invoicePriorIvNo: prior ? prior.ivNo : '' };
  };
  for (const [g, list] of groups) {
    const dated = list.filter((d) => d.issue !== null).sort(earlier);
    const first = dated.filter((d) => d.qualifies)[0] || dated[0] || null;
    let res;
    if (!first) res = { dealType: '', dealTypeBasis: '', priorIvNo: '', priorIssueDate: '', firstIvNo: '' };
    else {
      const prior = (byWho.get(first.who) || []).filter((x) => x.group !== g && x.issue < first.issue).sort(earlier).pop() || null;
      const basis = !prior ? 'new-taxid' : prior.issue >= twoYearsBefore(first.issue) ? 'within-2y' : 'lapsed-2y';
      res = { dealType: basis === 'within-2y' ? REC : NEW, dealTypeBasis: basis, priorIvNo: prior ? prior.ivNo : '', priorIssueDate: prior ? fmt(prior.issue) : '', firstIvNo: first.ivNo };
    }
    for (const d of list) {
      out.set(d.id, { ...res, dealKey: d.dealKey, keyFallback: d.fallback.join(','), creditedPreVat: d.credited, fullyCredited: d.fullyCredited,
        qualifies: d.qualifies, peakTaxId: d.peakTaxId, doc: d, ...byInvoice(d) });
    }
  }
  return { docs, of: (row) => { const d = docOfRow(docs, row); return d ? out.get(d.id) : null; }, byId: out };
}
function docOfRow(docs, row) {
  if (docs.rowDoc && docs.rowDoc.has(row)) return docs.rowDoc.get(row);
  if (row.peakIvId && docs.has(row.peakIvId)) return docs.get(row.peakIvId);
  for (const d of docs.values()) if (d.rows.includes(row)) return d;
  return null;
}

// The deal type a new deal for this tax ID would get if its first INV were issued on `on` (the QT form's preview).
function preview(input, taxId, on) {
  const tax = digits(taxId);
  if (tax.length !== 13) return { dealType: '', basis: '', priorIvNo: '', priorIssueDate: '' };
  const docs = documents(input);
  const prior = [...docs.values()].filter((d) => d.qualifies && d.who === 'tax:' + tax && d.issue <= on).sort(earlier).pop() || null;
  const basis = !prior ? 'new-taxid' : prior.issue >= twoYearsBefore(on) ? 'within-2y' : 'lapsed-2y';
  return { dealType: basis === 'within-2y' ? REC : NEW, basis, priorIvNo: prior ? prior.ivNo : '', priorIssueDate: prior ? fmt(prior.issue) : '' };
}

// Fields refresh() keeps on an Invoices row.
const FIELDS = ['dealType', 'dealTypeBasis', 'priorIvNo', 'priorIssueDate', 'dealKey', 'keyFallback'];

// Months already reported (DEALTYPE_LOCK_BEFORE=YYYY-MM): rows issued before that month keep their deal type on
// automatic updates. Off by default: a later void / credit note recomputes closed months too (Frame, 23/12/2026).
// The admin recompute (S6) is not held by it.
function lockedBefore() {
  const m = /^(\d{4})-(\d{2})$/.exec(String(process.env.DEALTYPE_LOCK_BEFORE || '').trim());
  return m ? Date.UTC(+m[1], +m[2] - 1, 1) : null;
}

async function inputs(hub) {
  // A failed read stops here: taken as "no history", it would turn old customers into New Logo.
  const [invoices, history, requests] = await Promise.all([hub.readTable('Invoices'), hub.readTable('PeakHistory'), hub.readTable('Requests')]);
  return { invoices, history, requests };
}

// Bring the Invoices rows in line with the rule.
//   include: PEAK INV ids / INV numbers to compute now (an INV just approved) even if never computed before
//   range:   { from, to } (ms) — the admin recompute (S6): every row of the groups issued in it; the old deal type is
//            kept in dealTypeManual the first time
//   dryRun:  report only
// Without include / range only rows already computed (dealTypeBasis set) move: a void, a credit note or a newly
// pulled PEAK history can change them. creditedPreVat follows the credit notes on every row.
async function refresh({ include = [], range = null, dryRun = false, input = null } = {}) {
  const hub = require('./hub');
  // No place for the PEAK history in this mode (the plain sheet): leave the deal types as they are.
  if (!input && !hub.stores('PeakHistory')) return { changed: 0, changes: [], skipped: 'no PeakHistory in this mode' };
  const data = input || await inputs(hub);
  const res = compute(data);
  const want = new Set(include.filter(Boolean).map((x) => String(x)));
  const lock = range ? null : lockedBefore();
  const changes = [];
  for (const row of data.invoices) {
    if (!row.ivNo) continue;
    const r = res.of(row);
    if (!r) continue;
    const f = {};
    const cr = r.creditedPreVat || 0;
    if (Math.abs(cr - num(row.creditedPreVat)) > 0.004) f.creditedPreVat = cr || '';
    const ms = dayMs(row.issueDate);
    const picked = want.has(String(row.peakIvId || '')) || want.has(up(row.ivNo));
    const inRange = range && ms !== null && ms >= range.from && ms <= range.to;
    const eligible = applies(row.segment) && (row.dealTypeBasis || picked || inRange) && !(lock !== null && ms !== null && ms < lock && !picked);
    if (eligible && r.dealTypeBasis) {
      if (inRange && !row.dealTypeBasis && !row.dealTypeManual && row.dealType) f.dealTypeManual = row.dealType;
      for (const k of FIELDS) if (String(row[k] ?? '') !== String(r[k] ?? '')) f[k] = r[k];
      if (FIELDS.some((k) => k in f)) f.dealTypeAt = hub.sheetDateTime();
    }
    if (!Object.keys(f).length) continue;
    changes.push({ ivNo: row.ivNo, peakIvId: row.peakIvId || '', from: row.dealType || '', to: f.dealType !== undefined ? f.dealType : row.dealType || '', fields: Object.keys(f) });
    if (!dryRun) { await hub.updateRow('Invoices', row._row, f); Object.assign(row, f); }
  }
  return { changed: changes.length, changes };
}

// After an INV is added, voided, edited or credited: refresh, never failing the caller (logged instead).
async function after(event, include = []) {
  const hub = require('./hub');
  try { return await refresh({ include }); }
  catch (e) { await hub.log('dealtype', 'refresh_failed', String(include[0] || event), String(e.message).slice(0, 300)).catch(() => {}); return null; }
}

// ---------------------------------------------------------------- S7 monthly drill-down (read only)
// Every deal-type INV row (B2B, B2S: see `segment` on the row) issued in the month, with why it counts in the KPI or not, and the totals HR Desk uses.
// A tax ID that is not a company's (does not start with 0) is left out: it is a person's ID card number.
// S4/S7 monthly drill-down. Like PEAK's own month: the INVs issued in the month (gross, by deal type) less the
// credit notes issued in the month (each on the deal type of the INV it credits, whatever month that INV was in).
// The amount of a later credit note therefore lands in its own month; a month already reported can still move between
// the two deal types (or lose an INV voided later), because deal types are recomputed. Every line says whether it
// counts in the KPI and why; the counted lines add up to the totals.
function monthly(input, month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  if (!m) throw Object.assign(new Error('month ต้องเป็น YYYY-MM'), { status: 400 });
  const from = Date.UTC(+m[1], +m[2] - 1, 1), to = Date.UTC(+m[1], +m[2], 1);
  const inMonth = (x) => x !== null && x >= from && x < to;
  const res = compute(input);
  const reqOpp = new Map((input.requests || []).filter((q) => q.requestId).map((q) => [q.requestId, firstOpp(q.opportunityId)]));
  const rows = [], seen = new Set();
  const totals = { newLogo: 0, recurringExpansion: 0, net: 0, gross: 0, credit: 0, rows: 0, counted: 0, creditNotes: 0,
    byInvoice: { newLogo: 0, recurringExpansion: 0 }, dealVsInvoice: { rows: 0, amount: 0 } };
  // Trace notes. One company name under several company tax IDs (each tax ID is its own customer by the rule), and one
  // tax ID under several PEAK contact codes (one customer here; a count by contact code would split it).
  const taxesOfName = new Map(), codesOfTax = new Map();
  for (const row of input.invoices) {
    const t = company(digits(row.taxId)), k = nameKey(row.company);
    if (t && k) { if (!taxesOfName.has(k)) taxesOfName.set(k, new Set()); taxesOfName.get(k).add(t); }
  }
  for (const d of res.docs.values()) {
    const t = company(d.taxId);
    if (t && d.contactCode) { if (!codesOfTax.has(t)) codesOfTax.set(t, new Set()); codesOfTax.get(t).add(d.contactCode); }
  }
  const notesOf = (row, r) => {
    const n = [], t = company(digits(row.taxId));
    if (taxIdMissing(row)) n.push(`taxid-missing:key=${row.clientCode || (r.doc && r.doc.contactCode) || r.dealKey || ''}`);
    else if (!t) n.push('personal-id:key=contactCode');
    const others = t && taxesOfName.get(nameKey(row.company));
    if (others && others.size > 1) n.push(`company-multi-taxid:${[...others].filter((x) => x !== t).join('|')}`);
    const codes = t && codesOfTax.get(t);
    if (codes && codes.size > 1) n.push(`taxid-multi-contact:${[...codes].join('|')}`);
    if ((r.keyFallback || '').includes('peakIvId')) n.push('no-deal-group:deal=this INV');
    if (r.invoiceDealType && label(row.dealType) && r.invoiceDealType !== label(row.dealType)) n.push(`deal-vs-invoice:first INV of deal ${r.firstIvNo || '-'}`);
    return n.join('; ');
  };
  const trace = (row, r) => ({ contactCode: row.clientCode || (r.doc && r.doc.contactCode) || '', taxIdMissing: taxIdMissing(row), firstIvNo: r.firstIvNo || '',
    invoiceDealType: r.invoiceDealType || '', invoiceDealTypeBasis: r.invoiceDealTypeBasis || '', invoicePriorIvNo: r.invoicePriorIvNo || '', notes: notesOf(row, r) });
  const why = (row, d, r, dup) => {
    if (dup) return 'duplicate-row';
    if (row.docStatus === 'Replaced') return 'replaced';
    if (d.void || row.docStatus === 'Cancelled') return 'void';
    if (!d.approved) return 'not-approved';
    if (!(num(d.preVat !== undefined ? d.preVat : row.preVat) > 0)) return 'zero-amount';
    if (!row.dealTypeBasis || !label(row.dealType)) return 'no-computed-dealtype';
    return '';
  };
  const add = (type, amt) => { if (type === NEW) totals.newLogo += amt; else totals.recurringExpansion += amt; totals.net += amt; };
  const addInv = (inv, amt, type) => {
    if (inv === NEW) totals.byInvoice.newLogo += amt; else totals.byInvoice.recurringExpansion += amt;
    if (inv !== type) { totals.dealVsInvoice.rows++; totals.dealVsInvoice.amount += amt; }
  };
  // The deal-type rows of the AR book by PEAK INV id / number, for the credit notes below.
  const bookOf = new Map();
  for (const row of input.invoices) {
    if (!row.ivNo || !applies(row.segment)) continue;
    const r = res.of(row) || {};
    const d = r.doc || {};
    const k = d.id || row.ivNo;
    if (!bookOf.has(k)) bookOf.set(k, { row, r, d });
    const ms = dayMs(row.issueDate);
    if (!inMonth(ms)) continue;
    const dup = seen.has(k); seen.add(k);
    const pre = r2(d.preVat !== undefined ? d.preVat : num(row.preVat));
    const type = label(row.dealType);
    const reason = why(row, d, r, dup);
    const counts = !reason;
    const tax = digits(row.taxId);
    rows.push({ line: 'INV', segment: row.segment, ivNo: row.ivNo, cnNo: '', peakIvId: row.peakIvId || '', dealKey: row.dealKey || r.dealKey || '', opportunityId: d.opp || reqOpp.get(row.requestId) || '',
      company: row.company || '', taxId: company(tax), issueDate: row.issueDate, amount: pre, preVat: pre, creditedToDate: r2(Math.min(pre, r.creditedPreVat || 0)),
      docStatus: row.docStatus || '', dealType: type, dealTypeBasis: row.dealTypeBasis || '', priorIvNo: row.priorIvNo || '', priorIssueDate: row.priorIssueDate || '',
      keyFallback: row.keyFallback || '', countsInKPI: counts, reason: reason || (type === NEW ? 'new-logo' : 'recurring-expansion'), ...trace(row, r) });
    totals.rows++;
    if (!counts) continue;
    totals.counted++; totals.gross += pre; add(type, pre); addInv(r.invoiceDealType || type, pre, type);
  }
  // Credit notes issued in the month against a deal-type INV of the AR book.
  const hist = input.history || [];
  const byNo = new Map([...bookOf.values()].map((x) => [up(x.row.ivNo), x]));
  const cnSeen = new Set();
  let cnOther = 0;
  for (const c of hist) {
    if (c.kind !== 'CN' || !inMonth(dayMs(c.issueDate))) continue;
    const ck = c.peakCnId || up(c.cnNo);
    if (ck && cnSeen.has(ck)) continue;
    if (ck) cnSeen.add(ck);
    const hit = (c.peakIvId && bookOf.get(c.peakIvId)) || byNo.get(up(c.ivNo));
    if (!hit) { if (approvedish(c.status)) cnOther++; continue; }
    const { row, d, r } = hit;
    const amt = r2(-num(c.preVat));
    const type = label(row.dealType);
    let reason = '';
    if (!approvedish(c.status)) reason = 'cn-not-approved';
    else if (d.void || row.docStatus === 'Cancelled' || row.docStatus === 'Replaced') reason = 'cn-on-void-inv';
    else if (!d.approved) reason = 'cn-on-unapproved-inv';
    else if (!row.dealTypeBasis || !type) reason = 'no-computed-dealtype';
    const counts = !reason;
    rows.push({ line: 'CN', segment: row.segment, ivNo: row.ivNo, cnNo: c.cnNo || '', peakIvId: row.peakIvId || '', dealKey: row.dealKey || '', opportunityId: d.opp || '',
      company: row.company || '', taxId: company(digits(row.taxId)), issueDate: c.issueDate, amount: amt, preVat: amt, creditedToDate: '', docStatus: c.status || '',
      dealType: type, dealTypeBasis: row.dealTypeBasis || '', priorIvNo: row.priorIvNo || '', priorIssueDate: row.priorIssueDate || '', keyFallback: row.keyFallback || '',
      countsInKPI: counts, reason: reason || 'credit-note', ...trace(row, r) });
    if (!counts) continue;
    totals.creditNotes++; totals.credit += -amt; add(type, amt); addInv(r.invoiceDealType || type, amt, type);
  }
  for (const k of ['newLogo', 'recurringExpansion', 'net', 'gross', 'credit']) totals[k] = r2(totals[k]);
  totals.byInvoice.newLogo = r2(totals.byInvoice.newLogo); totals.byInvoice.recurringExpansion = r2(totals.byInvoice.recurringExpansion);
  totals.dealVsInvoice.amount = r2(totals.dealVsInvoice.amount);
  // PEAK's side for the same month, on the same INVs (the deal-type INVs of the AR book) so the two can be compared,
  // plus what PEAK holds that the book does not (any segment: PEAK's list has none).
  const book = new Set(input.invoices.map((x) => x.peakIvId).filter(Boolean));
  const ivOnce = new Set();
  const peakInv = hist.filter((h) => h.kind === 'INV' && inMonth(dayMs(h.issueDate)) && approvedish(h.status) && !ivOnce.has(h.peakIvId) && ivOnce.add(h.peakIvId));
  const mine = peakInv.filter((h) => bookOf.has(h.peakIvId));
  const cnOnce = new Set();
  const myCn = hist.filter((h) => {
    if (h.kind !== 'CN' || !inMonth(dayMs(h.issueDate)) || !approvedish(h.status) || !((h.peakIvId && bookOf.has(h.peakIvId)) || byNo.has(up(h.ivNo)))) return false;
    const k = h.peakCnId || up(h.cnNo);
    if (k && cnOnce.has(k)) return false;
    if (k) cnOnce.add(k);
    return true;
  });
  const peak = { invPreVat: r2(mine.reduce((t, h) => t + num(h.preVat), 0)), cnPreVat: r2(myCn.reduce((t, h) => t + num(h.preVat), 0)), invCount: mine.length,
    allInvPreVat: r2(peakInv.reduce((t, h) => t + num(h.preVat), 0)), allInvCount: peakInv.length, creditNotesOnOtherInvs: cnOther,
    notInBook: peakInv.filter((h) => !book.has(h.peakIvId)).map((h) => h.ivNo), historyRows: hist.length };
  peak.net = r2(peak.invPreVat - peak.cnPreVat);
  totals.diffVsPeak = r2(totals.net - peak.net);
  return { month, segments: segments(), rows, totals, peak };
}

module.exports = { NEW, REC, TYPES, BASIS, FIELDS, segments, applies, label, dayMs, fmt, twoYearsBefore, oppOf, documents, compute, preview, refresh, after, inputs, monthly, lockedBefore, taxIdMissing, nameKey };
