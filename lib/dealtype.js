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
      res = { dealType: basis === 'within-2y' ? REC : NEW, dealTypeBasis: basis, priorIvNo: prior ? prior.ivNo : '', priorIssueDate: prior ? fmt(prior.issue) : '', firstIvNo: first.ivNo, firstDoc: first, priorDoc: prior };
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
// The same plus the change log, for the monthly export.
async function exportInputs(hub) {
  const [data, log] = await Promise.all([inputs(hub), hub.readTable('DealTypeLog')]);
  return { ...data, log };
}

// ---------------------------------------------------------------- change log
// Deal types are recomputed, closed months too, so every change of a type already on a row is logged (table DealTypeLog,
// database only): the type before, when, and what caused it, worked out from the documents:
//   cn:<peakCnId>[,…]     the earlier INV (or the deal's first INV) is now fully credited
//   void:<peakIvId>       … is now void / cancelled (the INV number when it has no PEAK id); not-approved:<…> likewise
//   cn-void:<peakCnId>    the credit note that had taken an earlier INV out was itself voided
//   prior-added:<peakIvId> an earlier INV of the customer is now known (PEAK history pull, a new or back-dated INV)
//   deal-key:<old key> / deal-first:<peakIvId> / customer:<peakIvId>  the QT, the deal's first INV or the tax ID was changed
//   first-compute         a value typed by hand replaced by the first computed one (the month had no computed type before)
//   edit                  anything else (a date, number or amount changed)
// Retention → Recurring/Expansion is the same type under its new name, and a first type on a row that had none is not a
// change: neither is logged. One exception: the log already ends in another type for that INV (its row was put back in
// the book without its types). That is a change from what the log says, logged as first-compute, so an INV's entries
// always follow on from each other.
const typeChanged = (from, to) => !!String(from || '').trim() && (label(from) || String(from).trim()) !== to;
function causeOf(row, r, docs, history) {
  if (!row.dealTypeBasis) return 'first-compute';
  if (row.dealKey && row.dealKey !== r.dealKey) return `deal-key:${row.dealKey}`;
  const id = (x) => x.peakIvId || x.ivNo;
  const cnOf = (x, ok) => [...new Set(history.filter((c) => c.kind === 'CN' && ok(c.status) && (c.peakIvId ? c.peakIvId === x.peakIvId : up(c.ivNo) === x.ivNo)).map((c) => c.peakCnId || up(c.cnNo)))].join(',');
  const gone = (x) => (x.void ? `void:${id(x)}` : x.fullyCredited ? `cn:${cnOf(x, approvedish)}` : !x.approved ? `not-approved:${id(x)}` : 'edit');
  const { doc, firstDoc: first, priorDoc: prior } = r;
  const old = row.priorIvNo ? [...docs.values()].find((x) => x.ivNo === up(row.priorIvNo) && fmt(x.issue) === row.priorIssueDate) : null;
  if (row.priorIvNo && !old) return 'edit';
  if (old && !old.qualifies) return gone(old);
  if (old && old.who !== doc.who) return `customer:${id(old)}`;
  // The deal's earlier INV dropped out, so the deal now starts later.
  const lost = [...docs.values()].filter((x) => x.group === doc.group && x !== first && !x.qualifies && x.issue !== null && x.issue <= first.issue).sort(earlier)[0];
  if (r.dealType === NEW) return old && first.issue <= old.issue ? `deal-first:${id(first)}` : lost ? gone(lost) : 'edit';
  if (lost && prior.issue >= lost.issue) return gone(lost);
  const back = cnOf(prior, voidish);
  return back ? `cn-void:${back}` : `prior-added:${id(prior)}`;
}
const logOf = (row, log) => log.filter((c) => (c.peakIvId && row.peakIvId ? c.peakIvId === row.peakIvId : up(c.ivNo) === up(row.ivNo) && dayMs(c.issueDate) === dayMs(row.issueDate)));
// The log is written before the rows. An entry whose row update then failed is left over: the row still has the type
// before it. The next run, in the same minute too, rewrites that entry instead of adding a second one. An entry with no
// type before (a first type) is kept only when the log ends in another type for that INV.
async function writeLog(hub, entries) {
  const old = await hub.readTable('DealTypeLog');
  const add = [];
  for (const [row, e] of entries) {
    const last = logOf(row, old).pop();
    if (!e.previousDealType) { if (last && last.dealType !== e.dealType) add.push({ ...e, previousDealType: last.dealType }); continue; }
    if (last && last.previousDealType === e.previousDealType && last.dealType === e.dealType) await hub.updateRow('DealTypeLog', last._row, e);
    else add.push(e);
  }
  if (add.length) await hub.appendRows('DealTypeLog', add);
}
// The logged changes of an Invoices row, oldest first: without a left-over entry (the row never moved), and once when two
// runs at the same moment logged the same change.
function changesOf(row, log) {
  const mine = logOf(row, log);
  const out = [];
  for (const c of mine) {
    const last = out[out.length - 1];
    if (last && last.previousDealType === c.previousDealType && last.dealType === c.dealType) out.pop();
    out.push(c);
  }
  while (out.length && out[out.length - 1].dealType !== row.dealType) out.pop();
  return out;
}

// Bring the Invoices rows in line with the rule.
//   include: PEAK INV ids / INV numbers to compute now (an INV just approved) even if never computed before
//   range:   { from, to } (ms) — the admin recompute (S6): every row of the groups issued in it; the old deal type is
//            kept in dealTypeManual the first time
//   dryRun:  report only
// Without include / range only rows already computed (dealTypeBasis set) move: a void, a credit note or a newly
// pulled PEAK history can change them. creditedPreVat follows the credit notes on every row.
// trigger: what started it (approve, void, edit, history_pull, recompute, …), kept in the change log next to the reason.
// signal: aborted = nobody waits for this run any more (after() ran out of time): it writes nothing further. A run cut
// between two rows is finished by the next one.
// seen: filled in for the caller as the run goes: res (what was computed) and rows (the rows that are to change).
async function refresh({ include = [], range = null, dryRun = false, input = null, trigger = '', signal = null, seen = {} } = {}) {
  const hub = require('./hub');
  // No place for the PEAK history in this mode (the plain sheet): leave the deal types as they are.
  if (!input && !hub.stores('PeakHistory')) return { changed: 0, changes: [], skipped: 'no PeakHistory in this mode' };
  const go = () => { if (signal && signal.aborted) throw new Error('stopped: ran out of time'); };
  const data = input || await inputs(hub);
  const res = seen.res = compute(data);
  const want = new Set(include.filter(Boolean).map((x) => String(x)));
  if (!input && !range) for (const id of await missed(hub, data.invoices)) want.add(id);
  const lock = range ? null : lockedBefore();
  const changes = [], writes = [], log = [];
  let typeMoves = 0;
  seen.rows = [];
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
    const change = { ivNo: row.ivNo, peakIvId: row.peakIvId || '', from: row.dealType || '', to: f.dealType !== undefined ? f.dealType : row.dealType || '', fields: Object.keys(f) };
    const moved = 'dealType' in f && typeChanged(row.dealType, f.dealType), blank = !String(row.dealType || '').trim();
    if (moved || (f.dealType && blank)) {
      const reason = causeOf(row, r, res.docs, data.history);
      if (moved) { change.reason = reason; typeMoves++; }
      log.push([row, { dealTypeChangedAt: f.dealTypeAt, ivNo: row.ivNo, peakIvId: row.peakIvId || r.doc.peakIvId || '', issueDate: row.issueDate, segment: row.segment,
        previousDealType: blank ? '' : row.dealType, dealType: f.dealType, previousBasis: row.dealTypeBasis || '', dealTypeBasis: r.dealTypeBasis,
        previousPriorIvNo: row.priorIvNo || '', priorIvNo: r.priorIvNo, reason, trigger: trigger || (range ? 'recompute' : '') }]);
    }
    changes.push(change);
    seen.rows.push(row);
    writes.push([row, f]);
  }
  if (!dryRun) {
    // The log first: if it cannot be written, no type moves unrecorded.
    go();
    if (log.length) await writeLog(hub, log);
    for (const [row, f] of writes) { go(); await hub.updateRow('Invoices', row._row, f); Object.assign(row, f); }
  }
  return { changed: changes.length, typeChanged: typeMoves, changes };
}

// A run that failed or ran out of time leaves one SyncLog line: reference = the numbers of the INVs behind it, detail =
// what happened · FIRST + the ids that were to get their first type · INV <number> ดีล <deal key>, …
// An INV with no computed type yet is left alone by a run without include, so the next run takes the FIRST ids from
// there. Only those: an INV that a void or an edit merely names keeps the type typed by hand until the admin recompute.
// Longer than one cell: the INV list goes on in lines named …_more (not read back).
// A line from before FIRST was written has no " · INV " part; its reference holds the ids.
const MISSED = /^refresh_(failed|timeout)$/, FIRST = 'คำนวณครั้งแรก: ', CELL = 1980; // of hub's 2,000 a cell, less the separators
const missedLines = (log) => log.filter((l) => l.source === 'dealtype' && MISSED.test(l.event));
function firstIds(l) {
  const at = String(l.detail).indexOf(` · ${FIRST}`);
  if (at >= 0) return String(l.detail).slice(at + 3 + FIRST.length).split(' · ')[0].split(',');
  return String(l.detail).includes(' · INV ') ? [] : String(l.reference).split(',');
}
const uncomputed = (invoices) => new Set(invoices.filter((r) => r.ivNo && !r.dealTypeBasis && applies(r.segment) && !['Cancelled', 'Replaced'].includes(r.docStatus)).flatMap((r) => [String(r.peakIvId || ''), up(r.ivNo)]).filter(Boolean));
const owedFirst = (open, log) => [...new Set(missedLines(log).flatMap(firstIds))].filter((id) => open.has(id));
// Read only when a row could need it.
async function missed(hub, invoices) {
  const open = uncomputed(invoices);
  return open.size ? owedFirst(open, await hub.readTable('SyncLog', { where: { source: 'dealtype' } }).catch(() => [])) : [];
}

// The INVs behind a run as Map number → deal key: the computed key when the run got that far (res), else what
// documents() would take from the row itself.
function dealsOf(invs, res) {
  const out = new Map(), docs = res ? [...res.docs.values()] : [];
  for (const x of invs) {
    const no = up(x && x.ivNo);
    if (!no || out.has(no)) continue;
    const d = docs.find((y) => y.peakIvId && y.peakIvId === x.peakIvId) || docs.find((y) => y.ivNo === no);
    out.set(no, (d && d.dealKey) || up(x.qtNo) || x.dealKey || firstOpp(x.opportunityId) || x.peakIvId || no);
  }
  return out;
}

// After an INV is added, voided, edited or credited: refresh, never failing the caller (logged instead) and never
// holding it up for longer than LIMIT: the user gets the answer, SyncLog says refresh_timeout, the next run catches up.
// The very last step of a request: save → SyncLog → chat → after(). It must be awaited (on Vercel nothing runs on after
// the answer), so whatever comes behind it waits for it, and is lost when the function is cut off meanwhile.
const LIMIT = { refresh: 8000, log: 1000 }; // ms; together under 10 s. A run takes well under 1 s on 1,500 INVs.
async function within(ms, p) {
  let t;
  try { return await Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(Object.assign(new Error(`เกิน ${ms / 1000} วินาที`), { late: true })), ms); })]); }
  finally { clearTimeout(t); }
}
// include: INVs to compute for the first time. invs: the rows (ivNo, peakIvId, qtNo, dealKey, opportunityId) of every INV
// behind this run, so that a line about a run that did not finish says which INV and which deal.
async function after(event, include = [], invs = []) {
  const hub = require('./hub');
  const stop = new AbortController(), seen = {};
  try { return await within(LIMIT.refresh, refresh({ include, trigger: event, signal: stop.signal, seen })); }
  catch (e) {
    stop.abort();
    const ids = include.filter(Boolean), deals = dealsOf(invs, seen.res), name = e.late ? 'refresh_timeout' : 'refresh_failed';
    const ref = [...deals.keys()].join(',') || ids.join(',') || event;
    const head = (e.late ? `dealtype ค้าง (${event}): คำนวณไม่เสร็จใน ${LIMIT.refresh / 1000} วินาที รอบคำนวณถัดไปทำต่อให้` : `${event}: ${String(e.message).slice(0, 300)}`) + (ids.length ? ` · ${FIRST}${ids.join(',')}` : '');
    // A cell takes CELL characters: the list of a long history pull goes on in more lines (…_more), so that one
    // refresh_timeout / refresh_failed line stays one run.
    const lists = [[]];
    let room = CELL - head.length;
    for (const [no, key] of deals) {
      const x = `${no} ดีล ${key}`;
      if (x.length + 2 > room) { lists.push([]); room = CELL; }
      lists[lists.length - 1].push(x); room -= x.length + 2;
    }
    const lines = lists.map((l, i) => [i ? name + '_more' : name, i ? l.map((x) => x.split(' ')[0]).join(',') : ref, [i ? '' : head, l.length && `INV ${l.join(', ')}`].filter(Boolean).join(' · ')]);
    // Kept in the server log too: the database that made the run late may not take the SyncLog row either.
    for (const l of lines) console.error('dealtype', ...l);
    await within(LIMIT.log, (async () => { for (const l of lines) await hub.log('dealtype', ...l, 2000); })()).catch(() => {});
    return null;
  }
}

// Why an INV row does not count in the KPI, '' when it does. d = its document (compute().of(row).doc).
function notCounted(row, d, dup) {
  if (dup) return 'duplicate-row';
  if (row.docStatus === 'Replaced') return 'replaced';
  if (d.void || row.docStatus === 'Cancelled') return 'void';
  if (!d.approved) return 'not-approved';
  if (!(num(d.preVat !== undefined ? d.preVat : row.preVat) > 0)) return 'zero-amount';
  if (!row.dealTypeBasis || !label(row.dealType)) return 'no-computed-dealtype';
  return '';
}

// What the step still owes, for the health page. Read only: a dry run over what is stored now, so anything a run that was
// cut off (with or without a SyncLog line) left behind shows up, and is gone once a later run has caught up.
//   stale         [{ ivNo, dealKey }]: rows the next run would change
//   timeouts / failures   SyncLog lines (refresh_timeout / refresh_failed) not caught up with: a stale row is of the same
//                 customer as an INV on the line, or was computed from it. A line that names no INV known here counts
//                 as long as any row is stale.
//   noComputed    [{ ivNo, dealKey }]: INVs the monthly export leaves out as no-computed-dealtype, issued from
//                 KPI_FROM on (the admin recompute's default start); noComputedOlder = how many before that
const KPI_FROM = Date.UTC(2026, 6, 1);
async function status(input, syncLog) {
  const seen = {}, lines = missedLines(syncLog);
  await refresh({ input, include: owedFirst(uncomputed(input.invoices), syncLog), dryRun: true, seen });
  const { res, rows } = seen;
  const name = (row) => ({ ivNo: row.ivNo, dealKey: res.of(row).dealKey });
  const who = new Set(rows.map((r) => res.of(r).doc.who)), priors = new Set(rows.map((r) => up(r.priorIvNo)).filter(Boolean));
  const waiting = rows.length ? lines.filter((l) => {
    const ids = new Set(String(l.reference).split(',').map(up)), docs = [...res.docs.values()].filter((d) => ids.has(d.ivNo) || ids.has(up(d.peakIvId)));
    return !docs.length || docs.some((d) => who.has(d.who) || priors.has(d.ivNo));
  }) : [];
  const out = { stale: rows.map(name), timeouts: waiting.filter((l) => l.event === 'refresh_timeout'), failures: waiting.filter((l) => l.event === 'refresh_failed'), noComputed: [], noComputedOlder: 0 };
  const once = new Set();
  for (const row of input.invoices) {
    const r = row.ivNo && applies(row.segment) && res.of(row), ms = dayMs(row.issueDate);
    if (!r || ms === null) continue;
    const k = `${r.doc.id}|${fmt(ms).slice(3)}`, dup = once.has(k);
    once.add(k);
    if (notCounted(row, r.doc, dup) !== 'no-computed-dealtype') continue;
    if (ms >= KPI_FROM) out.noComputed.push(name(row)); else out.noComputedOlder++;
  }
  return out;
}

// ---------------------------------------------------------------- S7 monthly drill-down (read only)
// Every deal-type INV row (B2B, B2S: see `segment` on the row) issued in the month, with why it counts in the KPI or not, and the totals HR Desk uses.
// A tax ID that is not a company's (does not start with 0) is left out: it is a person's ID card number.
// S4/S7 monthly drill-down. Like PEAK's own month: the INVs issued in the month (gross, by deal type) less the
// credit notes issued in the month (each on the deal type of the INV it credits, whatever month that INV was in).
// The amount of a later credit note therefore lands in its own month; a month already reported can still move between
// the two deal types (or lose an INV voided later), because deal types are recomputed. Every line says whether it
// counts in the KPI and why; the counted lines add up to the totals.
// typeChanges = the INVs issued in the month whose deal type changed after that month ended (see the change log), and
// totals.movedAfterMonthEnd = what those changes did to this month's KPI (signed; now less movedAfterMonthEnd = with the
// types from before those changes). A first-compute is listed but only counted as rows: there was no computed type, so
// no KPI, before it; a change after the first compute is a normal change.
function monthly(input, month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  if (!m) throw Object.assign(new Error('month ต้องเป็น YYYY-MM'), { status: 400 });
  const from = Date.UTC(+m[1], +m[2] - 1, 1), to = Date.UTC(+m[1], +m[2], 1);
  const inMonth = (x) => x !== null && x >= from && x < to;
  const res = compute(input);
  const reqOpp = new Map((input.requests || []).filter((q) => q.requestId).map((q) => [q.requestId, firstOpp(q.opportunityId)]));
  const rows = [], seen = new Set();
  const totals = { newLogo: 0, recurringExpansion: 0, net: 0, gross: 0, credit: 0, rows: 0, counted: 0, creditNotes: 0,
    byInvoice: { newLogo: 0, recurringExpansion: 0 }, dealVsInvoice: { rows: 0, amount: 0 },
    movedAfterMonthEnd: { lines: 0, newLogo: 0, recurringExpansion: 0, firstCompute: 0 } };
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
  const add = (type, amt) => { if (type === NEW) totals.newLogo += amt; else totals.recurringExpansion += amt; totals.net += amt; };
  const addInv = (inv, amt, type) => {
    if (inv === NEW) totals.byInvoice.newLogo += amt; else totals.byInvoice.recurringExpansion += amt;
    if (inv !== type) { totals.dealVsInvoice.rows++; totals.dealVsInvoice.amount += amt; }
  };
  // The change log on a line, and its part in what moved after the month ended.
  const typeChanges = [];
  const changed = (row) => {
    const all = changesOf(row, input.log || []), last = all[all.length - 1];
    const late = all.filter((c) => { const ms = dayMs(c.dealTypeChangedAt); return ms !== null && ms >= to; });
    const real = late.filter((c) => c.reason !== 'first-compute');
    return { late, real, fields: { previousDealType: last ? last.previousDealType : '', dealTypeChangedAt: last ? last.dealTypeChangedAt : '', dealTypeChangeReason: last ? last.reason : '', changedAfterMonthEnd: late.length > 0 } };
  };
  const move = ({ late, real }, amt, type) => {
    const m = totals.movedAfterMonthEnd;
    if (late.length > real.length) m.firstCompute++;
    if (!real.length || label(real[0].previousDealType) === type) return; // nothing, or moved and moved back
    m.lines++;
    m.newLogo += type === NEW ? amt : -amt; m.recurringExpansion += type === NEW ? -amt : amt;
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
    const reason = notCounted(row, d, dup);
    const counts = !reason;
    const tax = digits(row.taxId);
    const ch = changed(row);
    rows.push({ line: 'INV', segment: row.segment, ivNo: row.ivNo, cnNo: '', peakIvId: row.peakIvId || d.peakIvId || '', dealKey: row.dealKey || r.dealKey || '', opportunityId: d.opp || reqOpp.get(row.requestId) || '',
      company: row.company || '', taxId: company(tax), issueDate: row.issueDate, amount: pre, preVat: pre, creditedToDate: r2(Math.min(pre, r.creditedPreVat || 0)),
      docStatus: row.docStatus || '', dealType: type, dealTypeBasis: row.dealTypeBasis || '', priorIvNo: row.priorIvNo || '', priorIssueDate: row.priorIssueDate || '',
      keyFallback: row.keyFallback || '', countsInKPI: counts, reason: reason || (type === NEW ? 'new-logo' : 'recurring-expansion'), ...trace(row, r), ...ch.fields });
    totals.rows++;
    if (ch.late.length && !dup) {
      typeChanges.push({ ivNo: row.ivNo, peakIvId: row.peakIvId || d.peakIvId || '', segment: row.segment, company: row.company || '', issueDate: row.issueDate, amount: pre, countsInKPI: counts,
        dealTypeBefore: (ch.real[0] || ch.late[0]).previousDealType, dealType: type, firstCompute: !ch.real.length,
        changes: ch.late.map((c) => ({ previousDealType: c.previousDealType, dealType: c.dealType, dealTypeChangedAt: c.dealTypeChangedAt, reason: c.reason, trigger: c.trigger, previousPriorIvNo: c.previousPriorIvNo, priorIvNo: c.priorIvNo })) });
    }
    if (!counts) continue;
    move(ch, pre, type);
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
    const ch = changed(row);
    rows.push({ line: 'CN', segment: row.segment, ivNo: row.ivNo, cnNo: c.cnNo || '', peakIvId: row.peakIvId || d.peakIvId || '', dealKey: row.dealKey || '', opportunityId: d.opp || '',
      company: row.company || '', taxId: company(digits(row.taxId)), issueDate: c.issueDate, amount: amt, preVat: amt, creditedToDate: '', docStatus: c.status || '',
      dealType: type, dealTypeBasis: row.dealTypeBasis || '', priorIvNo: row.priorIvNo || '', priorIssueDate: row.priorIssueDate || '', keyFallback: row.keyFallback || '',
      countsInKPI: counts, reason: reason || 'credit-note', ...trace(row, r), ...ch.fields });
    if (!counts) continue;
    move(ch, amt, type);
    totals.creditNotes++; totals.credit += -amt; add(type, amt); addInv(r.invoiceDealType || type, amt, type);
  }
  for (const k of ['newLogo', 'recurringExpansion', 'net', 'gross', 'credit']) totals[k] = r2(totals[k]);
  totals.byInvoice.newLogo = r2(totals.byInvoice.newLogo); totals.byInvoice.recurringExpansion = r2(totals.byInvoice.recurringExpansion);
  for (const k of ['newLogo', 'recurringExpansion']) totals.movedAfterMonthEnd[k] = r2(totals.movedAfterMonthEnd[k]);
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
  return { month, segments: segments(), rows, typeChanges, totals, peak };
}

module.exports = { NEW, REC, TYPES, BASIS, FIELDS, segments, applies, label, dayMs, fmt, twoYearsBefore, oppOf, documents, compute, preview, refresh, after, status, LIMIT, inputs, exportInputs, changesOf, monthly, lockedBefore, taxIdMissing, nameKey };
