'use strict';
// The data check (Epic 4, "ตรวจข้อมูล" page): PEAK's invoice report against the AR book (Invoices tab).
// PEAK is the truth for documents and payment; the lists say where the AR book has to follow it.
const ar = require('../documents/ar');
const { up, round2, paidShare, PEAK_PAID } = require('../sales/salespipe');

function checks(invs, pi, pq = [], bookOk = new Set()) {
  const every = pi.filter((r) => r.ivNo);
  if (!every.length) return null;
  const seenOk = (r) => /^ok\|/.test(String(r.review || ''));
  // The AR book is kept in full from CURRENT_FROM on: older INVs in PEAK's report were never in it, so they are
  // not a disagreement and are left out of every list below.
  const cur = (r) => { const d = ar.parseDate(r.issueDate); return d !== null && d >= ar.CURRENT_FROM; };
  const live = every.filter((r) => !seenOk(r) && cur(r));
  const ms = every.filter(cur).map((r) => ar.parseDate(r.issueDate));
  if (!ms.length) return null;
  const from = Math.min(...ms), to = Math.max(...ms);
  // The report's last day is only complete if it was uploaded on a later day: an INV approved after the export is not
  // in it yet, so on a same-day export the last day is not compared from the AR book's side.
  const upAt = Math.max(...every.filter((r) => !/PEAK API/.test(r.product || '')).map((r) => ar.parseDate(String(r.importedAt || '').slice(0, 10)) ?? -Infinity));
  const lastFull = upAt > to ? to : to - 864e5;
  const book = new Map(invs.map((r) => [up(r.ivNo), r])), peak = new Map(live.map((r) => [up(r.ivNo), r])), known = new Set(every.map((r) => up(r.ivNo)));
  const row = (no, p, b) => ({ ivNo: no, company: (p && p.company) || (b && b.company) || '', date: (p && p.issueDate) || (b && b.issueDate) || '',
    peak: p ? { status: p.status, preVat: round2(ar.num(p.preVat)) } : undefined, book: b ? { state: b.state, preVat: round2(b.preVatN || 0), paidDate: b.paidDate || '' } : undefined });
  const out = { from: ar.fmt(from), to: ar.fmt(to), bookTo: ar.fmt(lastFull), reviewed: every.filter(seenOk).map((r) => ({ ivNo: up(r.ivNo), company: r.company, date: r.issueDate, note: String(r.review).split('|').slice(1).join(' · ') })), peakOnly: [], bookOnly: [], paidInPeak: [], paidInBook: [], amount: [], badNo: [] };
  for (const [no, p] of peak) {
    const b = book.get(no);
    if (!b || b.state === 'Closed') { out.peakOnly.push({ ...row(no, p, b), cancelledInBook: b ? true : undefined }); continue; }
    const open = b.state === 'Outstanding' || b.state === 'Overdue';
    if (p.status === PEAK_PAID && open) out.paidInPeak.push(row(no, p, b));
    else if (p.status !== PEAK_PAID && b.state === 'Paid') out.paidInBook.push(row(no, p, b));
    if (Math.abs(ar.num(p.preVat) - (b.preVatN || 0)) > 1) out.amount.push(row(no, p, b));
  }
  for (const [no, b] of book) {
    if (!/^IV-?\d{6,}$/.test(no)) { if (b.issueMs !== null && b.issueMs >= from) out.badNo.push(row(no, null, b)); continue; }
    if (known.has(no) || bookOk.has(no) || b.state === 'Closed' || b.issueMs === null || b.issueMs < from || b.issueMs > lastFull) continue;
    out.bookOnly.push(row(no, null, b));
  }
  // INVs with no QT number in PEAK and none in the AR book either: issued without a QT, or the reference was left out.
  out.noQt = live.filter((p) => { const b = book.get(up(p.ivNo)); return !p.qtNo && !(b && (b.qtNo || b.requestId)); }).map((p) => row(up(p.ivNo), p, book.get(up(p.ivNo))));
  // QTs PEAK calls fully invoiced whose INVs do not add up to the QT.
  const sumByQt = new Map();
  for (const p of every) if (p.qtNo && up(p.qtNo) !== 'NONE') { const k = up(p.qtNo), o = sumByQt.get(k) || sumByQt.set(k, { sum: 0, nos: [] }).get(k); o.sum += ar.num(p.preVat); o.nos.push(up(p.ivNo)); }
  out.qtAmount = pq.filter((q) => cur(q) && q.status === 'ออกครบแล้ว' && sumByQt.has(up(q.qtNo)) && Math.abs(sumByQt.get(up(q.qtNo)).sum - ar.num(q.preVat)) > 1)
    .map((q) => ({ qtNo: up(q.qtNo), company: q.company, date: q.issueDate, total: round2(ar.num(q.preVat)), invoiced: round2(sumByQt.get(up(q.qtNo)).sum), ivNos: sumByQt.get(up(q.qtNo)).nos.join(', ') }));
  // Before CURRENT_FROM the AR book is not complete, so only one thing is asked there: an INV PEAK still calls
  // unpaid that nobody follows (not in the book, or cancelled there).
  out.oldOpen = every.filter((p) => !cur(p) && !seenOk(p) && p.status !== PEAK_PAID && ar.parseDate(p.issueDate) !== null)
    .filter((p) => { const b = book.get(up(p.ivNo)); return !b || b.state === 'Closed'; }).map((p) => row(up(p.ivNo), p, book.get(up(p.ivNo))));
  // Both sides in one line each (pre-VAT, INVs issued in the checked period), and how much of the gap each list explains.
  const sum = (xs, f) => round2(xs.reduce((t, x) => t + f(x), 0));
  const pk = every.filter(cur), bk = invs.filter((b) => b.state !== 'Closed' && b.issueMs !== null && b.issueMs >= from && b.issueMs <= to && /^IV-?\d{6,}$/.test(up(b.ivNo)));
  const bookOpen = (b) => (b.preVatN || 0) * (1 - paidShare(b));
  out.totals = {
    peak: { n: pk.length, preVat: sum(pk, (p) => ar.num(p.preVat)), open: sum(pk.filter((p) => p.status !== PEAK_PAID), (p) => ar.num(p.preVat)), openN: pk.filter((p) => p.status !== PEAK_PAID).length },
    book: { n: bk.length, preVat: sum(bk, (b) => b.preVatN || 0), open: sum(bk, bookOpen), openN: bk.filter((b) => bookOpen(b) > 0.009).length },
  };
  for (const k of ['peakOnly', 'bookOnly', 'paidInPeak', 'paidInBook', 'amount', 'badNo', 'noQt', 'qtAmount', 'oldOpen']) out[k].sort((a, b) => (ar.parseDate(b.date) || 0) - (ar.parseDate(a.date) || 0));
  return out;
}

// The same question starting from the INV: INVs issued in a month (every INV in the AR book, with or without a QT)
// and how much of them has been collected, pre-VAT. One row per month × seller × customer group, 36 months back.
// INVs that are only in PEAK's report (the AR book never had them, e.g. all of 2025) are added from the report:
// collected = PEAK says "รับชำระแล้ว" (a part payment is not known), no seller, customer group guessed. `pk` counts them.

module.exports = { checks };
