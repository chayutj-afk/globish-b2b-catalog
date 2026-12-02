// Sales pipeline for the "ยอดขาย" page: quotations → invoiced → collected, all before VAT.
//
// PEAK's reports are read in lib/peak-check/reports.js and checked against the AR book in lib/peak-check/checks.js.
// Two sources of quotations:
//   PeakQuotes / PeakInvoices tabs  — PEAK's own quotation and invoice reports (Excel), uploaded on the page. They carry
//       every QT of the year with PEAK's status (fully / partly invoiced, accepted, waiting, expired, rejected) and, on
//       the invoice report, the QT each INV was issued from. No API quota is used.
//   Requests tab                    — QTs asked for through the app that are not in the last upload yet.
// The Invoices tab (the AR book) adds what PEAK's report does not know: part payments, seller, customer group.
const ar = require('../documents/ar');

const round2 = (n) => Math.round(n * 100) / 100;
const up = (v) => String(v || '').trim().toUpperCase();
const QT_LIVE = ['qt_approved', 'accepted', 'iv_requested', 'iv_issued'];
// PEAK quotation status → where the QT stands. Drafts are not quotations yet.
const BUCKET = { 'ออกครบแล้ว': 'won', 'ออกบางส่วน': 'part', 'ยอมรับแล้ว': 'open', 'รอตอบรับ': 'open', 'พ้นกำหนด': 'lost', 'ปฏิเสธแล้ว': 'lost' };
const DRAFT = 'ร่าง';
const PEAK_PAID = 'รับชำระแล้ว';
const PEAK_ONLY = '(ไม่ระบุ · จากรายงาน PEAK)';

// Share of an INV's pre-VAT amount that has been collected (bank charges the company absorbed count as collected).
const paidShare = (r) => (r.state === 'Paid' ? 1 : r.received > 0 && r.expectedFull > 0 ? Math.min(1, (r.received + (r.fee || 0)) / r.expectedFull) : 0);

// ── Upload ──────────────────────────────────────────────────────────────────────────────────────────────────────────
// ── Pipeline ────────────────────────────────────────────────────────────────────────────────────────────────────────
// Customer group of a QT nobody invoiced (so nothing in the AR book says it): from the product name. An estimate.
const ORG = /บริษัท|จำกัด|มหาชน|ห้างหุ้นส่วน|หจก|co\.|ltd|limited|company|\binc\b|corp|pte|plc|มหาวิทยาลัย|โรงเรียน|วิทยาลัย|สมาคม|มูลนิธิ|สถาบัน|สำนักงาน|ธนาคาร|การไฟฟ้า|กรม|กระทรวง|องค์การ|เทศบาล/i;
const SCHOOL = /โรงเรียน|มหาวิทยาลัย|วิทยาลัย|สถานศึกษา|\bschool\b|university|college/i;
const GOV = /สำนัก(?!งานใหญ่)|หน่วย|กอง|กรม|กระทรวง|เทศบาล|องค์การ|ผู้อำนวยการ|กรุงเทพมหานคร|การไฟฟ้า|การประปา|ราชการ|จังหวัด|ศาล|ตำรวจ|กองทัพ/;
function guessSeg(q) {
  const m = /B2[BCEGS]/.exec(String(q.product || ''));
  if (m) return m[0];
  const name = String(q.company || '');
  if (SCHOOL.test(name)) return 'B2S';
  if (GOV.test(name)) return 'B2G';
  if (!ORG.test(name)) return 'B2C';
  return /^\s*\d+\s*-\s*\(/.test(String(q.product || '')) ? 'B2E' : 'B2B'; // "5280 - (Xtra Plus) …" is a Whitehouse package
}

// reqs: Requests rows · invs: every Invoices row, enriched (ar.enrich + preVatN) · pq / pi: the PEAK report tabs
// sees(row): may this user see a document of this seller / customer group
// A QT asked for through the app (not a row brought in from PEAK): its seller, customer group and INV links were
// recorded when it was made, so nothing about it is estimated.
const isApp = (req) => !!(req && req.requestId && !/^LEGACY-/i.test(req.requestId));
// The day the first QT was asked for through the app: from then on the app is the source for QTs made in it.
function appSince(reqs) {
  const ms = reqs.filter((q) => isApp(q) && q.peakQtNo).map((q) => ar.parseDate(q.createdAt)).filter((x) => x !== null);
  return ms.length ? ar.fmt(Math.min(...ms)) : '';
}

// An accepted QT that never got an INV stays "accepted" in PEAK for ever (only a waiting QT expires there). After this
// many days past its valid-until date it counts as not closed.
const STALE_DAYS = 90;
// The same quote sent again: same customer, same pre-VAT amount, at most this many days after the previous one.
const DUP_DAYS = 30;
const DAY = 86400e3;

// Re-quotes are counted once. Within a run of same-customer, same-amount QTs: every invoiced QT is a real sale and
// stays; of the ones never invoiced, a run with a sale keeps only those still open (they may be a new order), a run
// without a sale keeps the latest. The rest get dup = the QT they repeat, and the page leaves them out of the sums.
function markDuplicates(list) {
  const by = new Map();
  for (const q of list) { const k = `${q.cust}|${Math.round(q.total)}`; if (!by.has(k)) by.set(k, []); by.get(k).push(q); }
  for (const xs of by.values()) {
    if (xs.length < 2) continue;
    xs.sort((a, b) => a.ms - b.ms);
    let run = [xs[0]];
    const close = () => {
      if (run.length > 1) {
        const isSold = (q) => q.inv > 0.009 || q.st === 'won' || q.st === 'part';
        const sold = run.filter(isSold);
        const keep = sold.length ? sold[sold.length - 1] : run[run.length - 1];
        for (const q of run) if (q !== keep && !isSold(q) && !(sold.length && q.st === 'open')) q.dup = keep.qtNo;
      }
    };
    for (let i = 1; i < xs.length; i++) { if (xs[i].ms - xs[i - 1].ms <= DUP_DAYS * DAY) run.push(xs[i]); else { close(); run = [xs[i]]; } }
    close();
  }
}

function pipeline({ reqs, invs, pq = [], pi = [], sees, today = ar.todayMs() }) {
  const byIv = new Map(), byReq = new Map(), byQt = new Map(), segOfTax = new Map();
  const put = (m, k, r) => { if (k) { if (!m.has(k)) m.set(k, []); m.get(k).push(r); } };
  for (const r of invs) {
    byIv.set(up(r.ivNo), r);
    if (r.state === 'Closed') continue;
    if (r.requestId) put(byReq, r.requestId, r);
    if (r.qtNo) put(byQt, up(r.qtNo), r);
    if (r.taxId && r.segment) segOfTax.set(String(r.taxId).trim(), r.segment);
  }
  const piByQt = new Map();
  for (const r of pi) if (up(r.qtNo) !== 'NONE') put(piByQt, up(r.qtNo), r);
  const reqByQt = new Map(reqs.filter((q) => q.peakQtNo).map((q) => [up(q.peakQtNo), q]));
  const out = [], seen = new Set();

  // INVs of one QT: PEAK's report first (it knows every INV of the QT), then INVs the AR book links to it that the
  // report does not have (issued after the upload). Each: pre-VAT amount and the share collected.
  const invoicesOf = (qtNo, requestId) => {
    const list = [], had = new Set();
    for (const p of piByQt.get(qtNo) || []) {
      const s = byIv.get(up(p.ivNo)); had.add(up(p.ivNo));
      // PEAK says whether the INV is settled; the AR book knows part payments of one that is not.
      list.push({ amt: ar.num(p.preVat), share: p.status === PEAK_PAID ? 1 : s && s.state !== 'Closed' ? paidShare(s) : 0, s });
    }
    for (const s of [...(byReq.get(requestId) || []), ...(byQt.get(qtNo) || [])]) {
      if (had.has(up(s.ivNo))) continue;
      had.add(up(s.ivNo)); list.push({ amt: s.preVatN || 0, share: paidShare(s), s });
    }
    return list;
  };
  const add = ({ qtNo, company, ms, total, st, ivs, floor = 0, req, src, link, cust, endMs }) => {
    const sum = ivs.reduce((t, x) => t + x.amt, 0);
    // PEAK says "fully invoiced" but no INV is known here (e.g. a 2025 QT without the 2025 invoice report): the QT
    // total counts as invoiced, and whether it was paid is not known.
    const blind = st === 'won' && !ivs.length;
    const inv = round2(blind ? total : Math.min(total, Math.max(sum, floor)));
    const paid = round2(Math.min(inv, ivs.reduce((t, x) => t + x.amt * x.share, 0)));
    // The status in the upload can be older than the INVs known here.
    let now = inv >= total - 1 ? 'won' : inv > 0.009 ? 'part' : st === 'won' ? 'open' : st;
    // Accepted long ago and never invoiced: not closed.
    // Accounting's verdict on the data-check card wins over the 90-day rule.
    const stale = now === 'open' && src.accepted && src.verdict !== 'open' && src.verdict !== 'lost' && today - (endMs ?? ms) > STALE_DAYS * DAY;
    if (stale || (src.verdict === 'lost' && now === 'open')) now = 'lost';
    const first = (ivs.find((x) => x.s) || {}).s;
    const sales = (req && (req.salesName || req.requestedBy)) || (first && (first.salesName || first.salesEmail)) || '(ไม่ระบุ)';
    const email = (req && req.requestedBy) || (first && first.salesEmail) || '';
    const seg = (req && req.segment) || (first && first.segment) || src.seg || 'Others';
    if (!sees({ salesEmail: email, segment: seg })) return;
    out.push({ qtNo, company, sales, seg, date: ar.fmt(ms), total, inv, paid, unk: blind ? inv : undefined, st: now, stale: stale || undefined, rv: src.verdict || undefined, app: isApp(req) || undefined, link: link || undefined, ms, cust: cust || up(company) });
  };

  for (const q of pq) {
    const qtNo = up(q.qtNo), st = BUCKET[q.status];
    if (!qtNo || !st || seen.has(qtNo)) continue; // drafts and unknown statuses are left out
    const ms = ar.parseDate(q.issueDate), total = round2(ar.num(q.preVat));
    if (ms === null || !(total > 0)) continue;
    seen.add(qtNo);
    const req = reqByQt.get(qtNo);
    const tax = String(q.taxId || '').trim();
    add({ qtNo, company: q.company, ms, total, st, ivs: invoicesOf(qtNo, req && req.requestId), req, link: req && req.peakDocLink,
      cust: /^\d{13}$/.test(tax) ? tax : '', endMs: ar.parseDate(q.validUntil) ?? undefined,
      src: { seg: segOfTax.get(tax) || guessSeg(q), accepted: q.status === 'ยอมรับแล้ว', verdict: String(q.review || '').split('|')[0] } });
  }
  // QTs from the app that the last upload does not have.
  for (const q of reqs) {
    const qtNo = up(q.peakQtNo);
    if (!qtNo || seen.has(qtNo) || !QT_LIVE.includes(q.status)) continue;
    const ms = ar.parseDate(q.qtApprovedAt) ?? ar.parseDate(q.createdAt), total = round2(ar.num(q.totalPreVat));
    if (ms === null || !(total > 0)) continue;
    seen.add(qtNo);
    // An INV issued from this QT before the app existed is only known as an amount (openingInvoiced / the sheet's total).
    add({ qtNo, company: q.company, ms, total, st: 'open', ivs: invoicesOf(qtNo, q.requestId), floor: Math.max(ar.num(q._invoicedPreVat), ar.num(q.openingInvoiced)), req: q, link: q.peakDocLink, src: {},
      cust: /^\d{13}$/.test(String(q.taxId || '').trim()) ? String(q.taxId).trim() : '' });
  }
  markDuplicates(out);
  return out.map(({ ms, cust, ...q }) => q);
}

// PEAK's invoice report against the AR book, for accounting: what one has and the other does not, and where they
// disagree on payment or amount. Only INVs issued inside the report's date range are compared.
function invoiceMonths(invs, today, { pi = [], known = invs, sees = () => true } = {}) {
  const from = Date.UTC(new Date(today).getUTCFullYear(), new Date(today).getUTCMonth() - 35, 1);
  const g = new Map();
  for (const r of invs) {
    if (r.state === 'Closed' || r.issueMs === null || r.issueMs < from || !(r.preVatN > 0)) continue;
    const m = ar.fmt(r.issueMs).slice(3), sales = r.salesName || r.salesEmail || '(ไม่ระบุ)', seg = r.segment || 'Others', k = [m, sales, seg].join('|');
    const o = g.get(k) || g.set(k, { m, sales, seg, n: 0, inv: 0, paid: 0, pk: 0 }).get(k);
    o.n++; o.inv += r.preVatN; o.paid += r.preVatN * paidShare(r);
  }
  const inBook = new Set(known.map((r) => up(r.ivNo)));
  for (const p of pi) {
    const d = ar.parseDate(p.issueDate), amt = ar.num(p.preVat);
    if (!p.ivNo || inBook.has(up(p.ivNo)) || d === null || d < from || !(amt > 0)) continue;
    const seg = guessSeg(p);
    if (!sees({ salesEmail: '', segment: seg })) continue;
    const m = ar.fmt(d).slice(3), sales = PEAK_ONLY, k = [m, sales, seg].join('|');
    const o = g.get(k) || g.set(k, { m, sales, seg, n: 0, inv: 0, paid: 0, pk: 0 }).get(k);
    o.n++; o.pk++; o.inv += amt; if (p.status === PEAK_PAID) o.paid += amt;
  }
  return [...g.values()].map((o) => ({ ...o, inv: round2(o.inv), paid: round2(o.paid) }));
}

module.exports = { pipeline, invoiceMonths, appSince, paidShare, guessSeg, BUCKET, DRAFT, STALE_DAYS, DUP_DAYS, PEAK_PAID, up, round2 };
