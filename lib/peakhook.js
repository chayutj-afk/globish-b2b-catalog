// PEAK webhook receiver: PEAK calls /api/peak-webhook/<type> on Create / Edit / Void / PaidPayment.
// The payload has the same shape as the API response ({ PeakInvoices: { invoices: [...] }, eventType, apiType }).
// PEAK sends every event of the type (also documents made by hand in PEAK), so everything we don't
// know is ignored. Auth: header x-api-key = PEAK_WEBHOOK_KEY (agreed with PEAK at activation).
//
// What it does, so accounting doesn't click twice:
//   quotation approved in PEAK  → Requests qt_draft → qt_approved
//   approved quotation edited    → new totals, warning for Sales (old PDF), Chat asks accounting to refresh
//   quotation voided in PEAK    → Requests qt_error with the recovery note (only when no INV request yet)
//   invoice created from a QT   → links it to the matching INV request (number, id, link)
//   invoice approved in PEAK    → INV request iv_issued + row in AR, same as accounting's "อนุมัติ"
//   payment recorded in PEAK    → AR paid (date, amount), pending Sales payment notices closed
//   receipt approved in PEAK    → the app's RT Draft request issued, RT No. into AR
// Nothing here writes to PEAK.

const crypto = require('crypto');
const hub = require('./hub');
const notify = require('./notify');
const peak = require('./peak');
const peaksync = require('./peaksync');
const { vatIncluded } = require('./pricing');
const LIVE_QT = ['qt_approved', 'accepted', 'iv_requested', 'iv_issued'];

const num = (x) => Number(String(x ?? '').replace(/,/g, '')) || 0;
const up = (s) => String(s || '').toUpperCase();
const dmyOf = (ymd) => { const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(ymd || '').replace(/-/g, '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const isVoid = (d) => !!(d && (Number(d.isVoid) === 1 || /void/i.test(d.status || '')));
const isApproved = (d) => !!(d && !isVoid(d) && /approve/i.test(d.status || ''));

function authorised(req) {
  const key = process.env.PEAK_WEBHOOK_KEY;
  const got = String(req.headers['x-api-key'] || '');
  if (!key || !got || got.length !== key.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(key));
}

// The documents in a payload, whatever the wrapper casing.
function docsOf(payload) {
  if (!payload || typeof payload !== 'object') return [];
  for (const v of Object.values(payload)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const w of Object.values(v)) if (Array.isArray(w)) return w.filter((x) => x && typeof x === 'object');
    }
  }
  return Array.isArray(payload.data) ? payload.data : [];
}

// Waits before re-reading a Draft whose approval event came ahead of PEAK's API (ms, in order).
const RECHECK = String(process.env.PEAK_HOOK_RECHECK_MS || '4000,7000').split(',').map(Number).filter((n) => n >= 0);
async function onQuotation(q, ev) {
  if (!q.id) return 'no id';
  const rows = await hub.readTable('Requests');
  let row = rows.find((r) => r.peakQtId === q.id);
  // An imported QT ("legacy:QO-…") is matched by number once, then keeps the real id.
  if (!row && q.code && !isVoid(q)) {
    row = rows.find((r) => r.peakQtId === `legacy:${q.code}`);
    if (row) { await hub.updateRow('Requests', row._row, { peakQtId: q.id }); row.peakQtId = q.id; }
  }
  if (!row) {
    // A QT made in PEAK itself: once approved it joins the Sales Desk on its own.
    if (isVoid(q) || !/approve|accept/i.test(q.status || '')) return 'not ours';
    const added = await peaksync.addQtFromPeak(q).catch((e) => { console.warn('addQtFromPeak', e.message); return { skip: 'error' }; });
    if (added.skip === 'belongs to a request') await notify.finance(`ℹ️ QT ${added.qtNo} ใน PEAK เป็นของคำขอ ${added.requestId} แต่คำขอยังไม่ได้ผูกเลข QT ใส่เลข QT ที่คำขอนั้น · ${notify.link('pend', undefined, { t: 'qt', q: added.requestId })}`).catch(() => {});
    if (added.skip === 'number in use') await notify.finance(`⚠️ QT ${added.qtNo} ออกใน PEAK โดยตรง แต่เลขนี้มีคำขอที่ใช้งานอยู่แล้ว (อาจเป็นเลขของใบที่ void) ระบบไม่ได้เพิ่มให้ ตรวจคำขอของเลขนี้ · ${notify.link('pend', undefined, { t: 'qt', q: added.qtNo })}`).catch(() => {});
    if (added.skip === 'error') await notify.finance(`⚠️ QT ${up(q.code)} ออกใน PEAK โดยตรง แต่เพิ่มเข้า Sales Desk ไม่สำเร็จ ลองอนุมัติ/แก้ใน PEAK อีกครั้ง หรือเพิ่มตอนขอ INV ด้วยเลข QT`).catch(() => {});
    if (added.skip) return `not ours (${added.skip})`;
    await notify.finance(`📥 QT ${added.qtNo} ออกใน PEAK โดยตรง · ${notify.co(added.company)} · เพิ่มเข้า Sales Desk แล้ว · ${added.sellerEmail ? await notify.at(added.sellerEmail, added.seller) : 'ยังไม่มีเซลเจ้าของ (เลือก Sales Performance ใน PEAK)'} · ${notify.link('pend', undefined, { t: 'qt', q: added.qtNo })}`).catch(() => {});
    return 'QT added from PEAK';
  }
  const at = hub.sheetDateTime();
  // QT moved to another contact in PEAK (e.g. re-issued in a learner's name): the request and its pending INV requests
  // follow, whatever else the event does (approve, edit). A failed read must not stop the rest of this event.
  if (!isVoid(q) && q.contactCode && String(q.contactCode).toUpperCase() !== String(row.clientCode || '').toUpperCase()) {
    const ch = await peaksync.syncQuotationContact(row, q).catch((e) => [`อ่านลูกค้าจาก PEAK ไม่ได้: ${String(e.message).slice(0, 80)}`]);
    if (ch.length) {
      await hub.log('peak-webhook', 'qt_contact', row.requestId, ch.join(', ')).catch(() => {});
      await notify.finance(`👤 QT ${row.peakQtNo} เปลี่ยนลูกค้าใน PEAK · ${ch.join(' · ')} · ${notify.link('pend', undefined, { t: 'qt', q: row.peakQtNo })}`).catch(() => {});
    }
  }
  if (isVoid(q)) {
    if (!['qt_draft', 'qt_approved', 'iv_requested'].includes(row.status)) return `void ignored (${row.status})`;
    const ivs = (await hub.readTable('InvoiceRequests')).filter((v) => v.requestId === row.requestId && !['rejected', 'iv_void'].includes(v.status));
    if (ivs.length) { await notify.finance(`⚠️ QT ${row.peakQtNo} ถูก void ใน PEAK แต่มีคำขอ INV ${ivs.length} ใบ · ${notify.co(row.company)} · ${notify.link('pend', undefined, { t: 'inv', q: row.peakQtNo })}`); return 'void with INV'; }
    await hub.updateRow('Requests', row._row, { status: 'qt_error', updatedAt: at, peakNote: `QT ${row.peakQtNo} ถูก void ใน PEAK ถ้าเผลอยกเลิก กด 'QT ถูกยกเลิกใน PEAK สร้างใหม่' ในหน้ารออนุมัติ` });
    return 'voided';
  }
  // PEAK sends the event for an approval a moment BEFORE its own API shows the QT as approved (seen
  // live: "no change (Edit · Draft)" for a QT accounting had just approved, so the card came back asking
  // for "check status"). For a Draft the app is waiting on, look again shortly.
  if (row.status === 'qt_draft' && !isApproved(q) && !/create/i.test(ev)) {
    for (const ms of RECHECK) {
      await new Promise((r) => setTimeout(r, ms));
      const d = await peak.getQuotation(q.id).catch(() => null);
      if (d && isVoid(d)) break;
      if (d && isApproved(d)) {
        const fresh = (await hub.readTable('Requests')).find((r) => r.requestId === row.requestId);
        if (!fresh || fresh.status !== 'qt_draft') return `no change (${fresh ? fresh.status : 'gone'})`;
        q = d; row = fresh;
        break;
      }
    }
  }
  const sig = peak.quotationSig(q);
  // qt_error with a QT number: accounting fixed or accepted the Draft in PEAK and approved it there (PEAK wins).
  if (isApproved(q) && (row.status === 'qt_draft' || (row.status === 'qt_error' && row.peakQtId))) {
    // PEAK wins: accounting may have edited the Draft (discount, quantity) before approving it. Take PEAK's
    // totals and lines first; the signature is written only with them, so a failed refresh is caught by the next edit event.
    const moved = await require('./qtlines').refreshRequest(row, q).catch((e) => { console.warn('refreshRequest', e.message); return false; });
    // A request flagged for its account codes and approved in PEAK anyway: accept it (PEAK wins) but say so.
    const acc = row.status === 'qt_error' ? await require('./qtdraft').accountProblems(q).catch(() => '') : '';
    await hub.updateRow('Requests', row._row, { status: 'qt_approved', qtApprovedAt: at, updatedAt: at, qtEditedAt: '', peakNote: `อนุมัติ QT ใน PEAK แล้ว (PEAK แจ้งอัตโนมัติ)${moved ? ' · ยอดถูกแก้ใน PEAK ก่อนอนุมัติ ใช้ยอดตาม PEAK' : ''}${acc ? ` · ⚠️ รหัสบัญชียังไม่ตรงกับบริการ: ${acc}` : ''}`, ...(q.documentLink ? { peakDocLink: q.documentLink } : {}) });
    await notify.chat(`✅ QT ${row.peakQtNo} อนุมัติแล้ว ใช้ได้เลย${moved ? ` · ยอดถูกแก้ใน PEAK ก่อนอนุมัติ เป็น ${num((row.vatMode ? row.vatMode === 'incl' : vatIncluded(row.segment)) ? row.totalInclVat : row.totalPreVat).toLocaleString('en-US', { maximumFractionDigits: 2 })}` : ''} · ${notify.co(row.company)} · ${await notify.at(row.requestedBy, row.salesName)} · ${notify.link('mine', undefined, { t: 'qt', q: row.peakQtNo })}`).catch(() => {});
    return 'approved';
  }
  // A QT Sales already sent out was edited in PEAK. PEAK's public link keeps the old PDF until someone
  // presses refresh in PEAK, so: take the new totals, warn Sales, ask accounting to refresh.
  if (LIVE_QT.includes(row.status) && !isVoid(q)) {
    const pre = num(q.preTaxAmount), net = num(q.netAmount);
    const changed = row.qtSig ? row.qtSig !== sig : (pre && Math.abs(pre - num(row.totalPreVat)) > 0.009);
    // Classification changed in PEAK (an Edit event): keep it on the request; the next INV follows it.
    const cls = /edit/i.test(ev) ? await peaksync.syncQuotationClasses(row, q).catch(() => false) : false;
    if (!changed) { if (!row.qtSig) await hub.updateRow('Requests', row._row, { qtSig: sig }); return cls ? 'classification updated' : 'no content change'; }
    const incl = row.vatMode ? row.vatMode === 'incl' : vatIncluded(row.segment);
    const f = { qtSig: sig, qtEditedAt: at, updatedAt: at, ...(q.documentLink ? { peakDocLink: q.documentLink } : {}) };
    if (pre) f.totalPreVat = pre;
    if (incl && net) f.totalInclVat = net;
    await hub.updateRow('Requests', row._row, f);
    await require('./qtlines').syncFromPeak(row.requestId, q).catch(() => null);
    const ivs = (await hub.readTable('InvoiceRequests')).filter((v) => v.requestId === row.requestId && !['rejected', 'iv_void'].includes(v.status));
    const asked = ivs.reduce((s, v) => s + (incl ? (num(v.amountInclVat) || num(v.amountPreVat) * 1.07) : num(v.amountPreVat)), 0);
    const total = incl ? net : pre;
    await notify.finance(`✏️ QT ${row.peakQtNo} ถูกแก้ใน PEAK · ${notify.co(row.company)} · ยอดใหม่ ${total.toLocaleString('en-US', { maximumFractionDigits: 0 })}${asked > total + 0.01 ? ' · ⚠️ ขอ INV เกินยอดใหม่' : ''} · กดรีเฟรชเอกสารใน PEAK · ${notify.link('pend', undefined, { t: 'qt', q: row.peakQtNo })}`);
    return 'edited';
  }
  return `no change (${ev} · ${q.status})`;
}

// step.saved(result): the document is saved: its SyncLog line now, before anyone is told. step.due(event, ids, invs): the
// deal types are to be refreshed (see dealtype.after); handle() does it once, after every document of the event is saved,
// logged and announced.
async function onInvoice(iv, ev, step) {
  if (!iv.id) return 'no id';
  const [ivreqs, invs] = await Promise.all([hub.readTable('InvoiceRequests'), hub.readTable('Invoices')]);
  const at = hub.sheetDateTime();

  // Payment recorded in PEAK → AR paid.
  if (/paid/i.test(ev) && !/void/i.test(ev)) {
    const a = invs.find((x) => x.peakIvId === iv.id) || invs.find((x) => peaksync.same(x.peakIvId, x.ivNo, iv));
    if (!a || a.paidDate) return a ? 'already paid' : 'AR row not found';
    // The payment event can also come before PEAK's read shows the INV as settled: look again before
    // calling it a part payment.
    if (num(iv.remainAmount) > 0.01) {
      for (const ms of RECHECK) {
        await new Promise((ok) => setTimeout(ok, ms));
        const d = await peak.getInvoice(iv.id).catch(() => null);
        if (d && num(d.remainAmount) <= 0.01 && ((d.paidPayments || d.payments || []).length)) { iv = d; break; }
      }
    }
    const pays = iv.paidPayments || iv.payments || [];
    const last = pays.map((p) => p.paymentDate || p.paidDate).filter(Boolean).sort().pop();
    const total = Math.round(pays.reduce((s, p) => s + num(p.paymentTotal ?? p.amount), 0) * 100) / 100;
    if (num(iv.remainAmount) > 0.01) return 'partly paid, left for accounting';
    const paidOn = dmyOf(last) || at.slice(0, 10);
    const arlib = require('./ar');
    const pp = arlib.fromPeakPayment(a, { payDate: paidOn, cheque: await require('./peak').isChequePayment(pays).catch(() => false) });
    if (pp.mode === 'await') {
      // Receipt dated ahead, or a cheque: the INV stays open until accounting confirms the money came in.
      await hub.updateRow('Invoices', a._row, { ...pp.fields, note: [a.note, pp.why === 'cheque' ? 'PEAK ลงรับเป็นเช็ค รอยืนยันเงินเข้า (แจ้งอัตโนมัติ)' : 'PEAK ออกใบเสร็จล่วงหน้า รอยืนยันเงินเข้า (แจ้งอัตโนมัติ)'].filter(Boolean).join(' · ').slice(0, 500) });
      return 'receipt in PEAK, waiting for the money: ' + a.ivNo;
    }
    await hub.updateRow('Invoices', a._row, { ...pp.fields, paidAmount: total || a.paidAmount, note: [a.note, 'รับเงินตาม PEAK (แจ้งอัตโนมัติ)'].filter(Boolean).join(' · ').slice(0, 500) });
    const notices = await hub.readTable('PaymentNotices').catch(() => []);
    for (const n of notices.filter((x) => up(x.ivNo) === up(a.ivNo) && x.status === 'new')) {
      await hub.updateRow('PaymentNotices', n._row, { status: 'matched', accountNote: 'รับเงินตาม PEAK แล้ว (แจ้งอัตโนมัติ)', doneBy: 'peak-webhook', updatedAt: at });
    }
    await notify.finance(`💰 PEAK บันทึกรับเงิน ${a.ivNo} · ${notify.co(a.company)} · รอออกใบเสร็จ · ${notify.link('pend', undefined, { t: 'rt', q: a.ivNo })}`);
    return 'paid';
  }
  if (isVoid(iv)) {
    const sy = await peaksync.syncInvoice(iv, { dealType: false });
    if (!sy) return 'not ours';
    step.due(sy.dealTypeDue, [], [sy.inv]);
    if (sy.changes.length) await step.saved('void synced');
    const who = sy.req ? ` · คำขอ ${sy.req.ivRequestId} ของ ${sy.req.salesName || sy.req.requestedBy || '-'}` : '';
    if (sy.changes.length) await notify.finance(`⚠️ INV ${iv.code} ถูก void ใน PEAK · ${notify.co((sy.ar || sy.req || {}).company)} · เอาออกจากยอดค้างรับแล้ว · ${notify.link('ar', undefined, { q: iv.code })}`);
    return 'void synced';
  }
  // Already in AR (issued): edits made in PEAK flow back (amount, dates, WHT, customer, classification).
  if (isApproved(iv) && invs.some((x) => x.peakIvId === iv.id || peaksync.same(x.peakIvId, x.ivNo, iv))) {
    const sy = await peaksync.syncInvoice(iv, { classes: /edit/i.test(ev), dealType: false });
    const shown = ((sy && sy.changes) || []).filter((c) => c !== 'กลุ่มจัดประเภท');
    const result = sy && sy.changes.length ? `synced: ${sy.changes.join(', ')}` : 'no change';
    if (sy) step.due(sy.dealTypeDue, [], [sy.inv]);
    if (shown.length) await step.saved(result);
    if (shown.length) await notify.finance(`✏️ INV ${iv.code} ถูกแก้ใน PEAK · ${notify.co((sy.ar || {}).company)} · อัปเดตแล้ว: ${shown.slice(0, 3).join(', ')} · ${notify.link('ar', undefined, { q: iv.code })}`);
    return result;
  }

  // Which INV request is this? Already linked by id, else the one from the same QT with the same amount.
  let row = ivreqs.find((x) => x.peakIvId === iv.id);
  if (!row) {
    const reqs = await hub.readTable('Requests');
    const qt = reqs.find((r) => (iv.referenceId && r.peakQtId === iv.referenceId) || (iv.referenceCode && up(r.peakQtNo) === up(iv.referenceCode)));
    const qtNo = up(iv.referenceCode || (qt && qt.peakQtNo));
    // Matching by QT + amount is a guess, so it is kept narrow:
    //  · a Draft is never matched this way. The app links its own Drafts by id the moment it makes them
    //    (a Draft event used to arrive first and get tied to ANOTHER request of the same amount);
    //    a Draft typed by hand in PEAK is linked when it is approved.
    //  · requests the app is creating a Draft for right now ("iv_creating") count as candidates, so an
    //    INV is not handed to a sibling of the same amount while its real request is mid-creation.
    if (!isApproved(iv)) return 'draft: not matched by amount';
    const cands = ivreqs.filter((x) => ['new', 'iv_draft', 'iv_creating'].includes(x.status) && !x.peakIvId
      && ((qt && x.requestId === qt.requestId) || (qtNo && up(x.qtNo) === qtNo))
      && (Math.abs(num(x.amountPreVat) - num(iv.preTaxAmount)) <= 0.05 || (num(x.amountInclVat) && Math.abs(num(x.amountInclVat) - num(iv.netAmount)) <= 0.01)));
    if (cands.length !== 1) {
      if (qtNo && cands.length > 1) await notify.finance(`ℹ️ INV ${iv.code} (${qtNo}) ตรงกับคำขอ ${cands.length} ใบ ใส่เลขเอง · ${notify.link('pend', undefined, { t: 'inv', q: qtNo })}`);
      if (cands.length) return 'ambiguous';
      // A request of this QT is still open (amount differs): accounting links it by entering the number there, so
      // the INV is not added a second way.
      // (Also one whose app-made Draft is still open: an INV typed again by hand in PEAK would be a duplicate.)
      const open = ivreqs.filter((x) => ['new', 'iv_draft', 'iv_creating'].includes(x.status) && ((qt && x.requestId === qt.requestId) || (qtNo && up(x.qtNo) === qtNo)));
      if (open.length) { await notify.finance(`ℹ️ INV ${iv.code} (${qtNo}) ยอดไม่ตรงกับคำขอ INV ที่เปิดอยู่ ${open.map((x) => x.ivRequestId).join(', ')} ถ้าเป็นใบเดียวกัน ใส่เลขที่คำขอนั้น · ${notify.link('pend', undefined, { t: 'inv', q: qtNo })}`).catch(() => {}); return 'open request, amount differs'; }
      // No request for it at all: an INV made in PEAK itself. It goes into the AR book now. If a request turns out to
      // be for it after all, entering its number on the request links the two (issueInv keeps this row).
      const added = await peaksync.addFromPeak(iv, { qt, dealType: false }).catch((e) => { console.warn('addFromPeak', e.message); return { skip: 'error', ivNo: up(iv.code) }; });
      if (added.skip === 'error') await notify.finance(`⚠️ INV ${added.ivNo} ออกใน PEAK โดยตรง แต่เพิ่มเข้าหน้าตามหนี้ไม่สำเร็จ ใช้ "นำเข้าหน้าตามหนี้" ที่หน้าตรวจข้อมูล · ${notify.link('recon')}`).catch(() => {});
      // Voided and issued again under the same number (e.g. the same INV in another customer's name): the cancelled
      // row is that INV. It moves to the new document and comes back, as "↻ อัปเดตจาก PEAK" / "แก้ในเลขเดิม" do.
      // Only a plainly cancelled row (not replaced by another INV, not one whose Sales was told to ask again), for the
      // same amount, and with no other INV request of that QT waiting: then it is the same INV issued again.
      const dead = added.skip === 'number of a cancelled row' ? invs.filter((x) => up(x.ivNo) === up(added.ivNo)) : [];
      const d0 = dead.length === 1 ? dead[0] : null;
      const sameAmt = d0 && Math.abs(num(iv.preTaxAmount) - num(d0.preVat)) <= 0.01;
      const waiting = d0 && d0.requestId && ivreqs.some((x) => x.requestId === d0.requestId && x.ivRequestId !== d0.ivRequestId && ['new', 'iv_draft', 'iv_creating'].includes(x.status));
      // An INV that itself came from PEAK (peak-auto) is left to accounting: its QT figure cannot be put back safely
      // when two events arrive at once. A row with no PEAK id is not moved either.
      if (d0 && d0.docStatus === 'Cancelled' && d0.peakIvId && d0.source !== 'peak-auto' && !/รอขอ INV ใหม่/.test(d0.note || '') && sameAmt && !waiting) {
        const out = await require('../api/invoice-requests').refreshFromPeak(d0.ivNo, { dealType: false }).catch((e) => { console.warn('reissue refresh', e.message); return { changes: [], error: e.message }; });
        const moved = !!out.changes && out.changes.some((c) => /ออกใหม่ใน PEAK เลขเดิม/.test(c));
        step.due(out.dealTypeDue, [], [out.inv]);
        if (moved) {
          await step.saved('reissued under the same number: row moved');
          await notify.finance(`♻️ INV ${added.ivNo} ออกใหม่ใน PEAK เลขเดิม · กลับมาในหน้าตามหนี้แล้ว · ${out.changes.filter((c) => !/กลุ่มจัดประเภท|ออกใหม่/.test(c)).slice(0, 3).join(', ') || 'ข้อมูลเหมือนเดิม'} · ${notify.link('ar', undefined, { q: added.ivNo })}`).catch(() => {});
        }
        if (moved) return 'reissued under the same number: row moved';
      }
      if (/number/.test(added.skip || '')) await notify.finance(`⚠️ INV ${added.ivNo} ออกใน PEAK โดยตรง แต่เลขนี้มีอยู่ในหน้าตามหนี้แล้ว (อาจเป็นเลขของใบที่ void) ระบบไม่ได้เพิ่มให้ ถ้าเป็นหนี้จริง เปิดแถวเลขนี้ในหน้าตามหนี้แล้วแก้สถานะเอกสารเป็นใช้งาน กด "อัปเดตจาก PEAK" · ${notify.link('ar', undefined, { q: added.ivNo })}`).catch(() => {});
      if (added.skip) return `not added: ${added.skip}`;
      step.due(added.dealTypeDue, [iv.id], [added.inv]);
      await step.saved('added to AR from PEAK');
      await notify.finance(`📥 INV ${added.ivNo} ออกใน PEAK โดยตรง · ${notify.co(added.company)} · เพิ่มเข้าหน้าตามหนี้แล้ว · ${added.sellerEmail ? await notify.at(added.sellerEmail, added.seller) : 'ยังไม่มีเซลเจ้าของ (เลือก Sales Performance ใน PEAK)'} · ${notify.link('ar', undefined, { q: added.ivNo })}`).catch(() => {});
      return 'added to AR from PEAK';
    }
    row = cands[0];
  }
  const link = iv.documentLink || row.peakDocLink || '';
  if (isApproved(iv)) {
    if (row.status === 'iv_issued') return 'already issued';
    if (!iv.code) return 'no document number in the event';
    await require('../api/invoice-requests').issueInv(row, { ivNo: up(iv.code), link, issueDate: dmyOf(iv.issuedDate) || row.wantedIssueDate, note: 'ออก INV ใน PEAK แล้ว (PEAK แจ้งอัตโนมัติ)', peakIvId: iv.id }, { saved: () => step.saved('issued'), due: step.due });
    return 'issued';
  }
  if (row.status === 'new' || row.status === 'iv_draft') {
    // PEAK sends the event for an approval a moment BEFORE its own API shows the INV as approved
    // (seen live: "linked draft" for an INV accounting had just approved, so the card kept asking for
    // "check status"). For a Draft the app already knows, look again shortly before giving up.
    if (row.peakIvId === iv.id && !/create/i.test(ev)) {
      for (const ms of RECHECK) {
        await new Promise((r) => setTimeout(r, ms));
        const d = await require('./peak').getInvoice(iv.id).catch(() => null);
        if (d && isVoid(d)) break;
        if (d && isApproved(d) && d.code) {
          const fresh = (await hub.readTable('InvoiceRequests')).find((x) => x.ivRequestId === row.ivRequestId);
          if (!fresh || fresh.status === 'iv_issued') return 'already issued';
          await require('../api/invoice-requests').issueInv(fresh, { ivNo: up(d.code), link: d.documentLink || link, issueDate: dmyOf(d.issuedDate) || fresh.wantedIssueDate, note: 'ออก INV ใน PEAK แล้ว (PEAK แจ้งอัตโนมัติ)', peakIvId: d.id }, { saved: () => step.saved('issued (after re-check)'), due: step.due });
          return 'issued (after re-check)';
        }
      }
    }
    await hub.updateRow('InvoiceRequests', row._row, { status: 'iv_draft', peakIvNo: up(iv.code), peakIvId: iv.id, peakDocLink: link, updatedAt: at });
    return 'linked draft';
  }
  return `no change (${row.status})`;
}

// Receipt approved in PEAK (an RT Draft the app made from a paid INV) → issued + RT No. in AR.
async function onReceipt(r, ev) {
  if (!r.id) return 'no id';
  if (isVoid(r)) {
    const sy = await peaksync.syncReceipt(r);
    if (!sy) return 'not ours';
    if (sy.changes.length) await notify.finance(`⚠️ ใบเสร็จ ${r.code} ถูก void ใน PEAK · ต้องออกใหม่ · ${notify.link('pend', undefined, { t: 'rt', q: r.code })}`);
    return 'void synced';
  }
  const row = (await hub.readTable('ReceiptRequests')).find((x) => x.peakRtId === r.id);
  if (!row) {
    if (/edit/i.test(ev)) { const sy = await peaksync.syncReceipt(r).catch(() => null); return sy ? 'synced' : 'not ours'; }
    return 'not ours';
  }
  if (isApproved(r) && row.status === 'issued' && /edit/i.test(ev)) { const sy = await peaksync.syncReceipt(r, { classes: true }); return `synced: ${((sy && sy.changes) || []).join(', ') || 'no change'}`; }
  // Approval event ahead of PEAK's own API (same as for QT and INV): look again shortly.
  if (row.status === 'rt_draft' && !isApproved(r) && !/create/i.test(ev)) {
    for (const ms of RECHECK) {
      await new Promise((ok) => setTimeout(ok, ms));
      const d = await peak.getReceipt(r.id).catch(() => null);
      if (d && isVoid(d)) break;
      if (d && isApproved(d)) {
        const fresh = (await hub.readTable('ReceiptRequests')).find((x) => x.rtRequestId === row.rtRequestId);
        if (!fresh || fresh.status !== 'rt_draft') return `no change (${fresh ? fresh.status : 'gone'})`;
        await require('../api/invoice-requests').finishRt(fresh, d, 'PEAK แจ้งอัตโนมัติ');
        return 'issued (after re-check)';
      }
    }
  }
  if (isApproved(r) && row.status === 'rt_draft') {
    await require('../api/invoice-requests').finishRt(row, r, 'PEAK แจ้งอัตโนมัติ');
    return 'issued';
  }
  return `no change (${ev} · ${r.status})`;
}

// PEAK's event may carry the whole document or only its id / status. Whenever the number, the status or
// the lines are missing, read the document from PEAK by id, so nothing is written from half a payload.
async function complete(type, d, ev) {
  // A "Void" event is the fact: PEAK's own read can still show the old status for a moment.
  const voided = /^void$/i.test(ev) ? { isVoid: 1 } : {};
  const whole = d.code && d.status && (type === 'receipt' || Array.isArray(d.products));
  if (!d.id || whole || peak.mode() === 'off') return { ...d, ...voided };
  const get = type === 'quotation' ? peak.getQuotation : type === 'invoice' ? peak.getInvoice : type === 'receipt' ? peak.getReceipt : null;
  const full = get ? await get(d.id).catch(() => null) : null;
  // The event itself says "Void": keep that even when the read failed.
  return { ...d, ...(full || {}), ...voided };
}

async function handle(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  if (!authorised(req)) return res.status(401).json({ ok: false });
  // Vercel rewrite /api/peak-webhook/:type → /api/users?view=peak-hook&type=:type (req.query has it; the path is a fallback).
  const u = new URL(req.url, 'http://x');
  const type = String((req.query && req.query.type) || u.searchParams.get('type') || u.pathname.split('/').pop() || '').toLowerCase();
  const payload = req.body || {};
  const ev = String(payload.eventType || payload.EventType || '');
  const out = [], due = { events: new Set(), ids: [], invs: [] };
  for (const d0 of docsOf(payload).slice(0, 10)) {
    let r, d = d0, logged = '';
    const step = {
      saved: async (result) => { logged = result; await hub.log('peak-webhook', `${type}_${ev || 'event'}`, d.code || d.id || '', result).catch(() => {}); },
      due: (event, ids = [], invs = []) => { if (event) { due.events.add(event); due.ids.push(...ids); due.invs.push(...invs); } },
    };
    try {
      d = await complete(type, d0, ev);
      r = type === 'quotation' ? await onQuotation(d, ev) : type === 'invoice' ? await onInvoice(d, ev, step) : type === 'receipt' ? await onReceipt(d, ev) : 'ignored type';
    } catch (e) {
      r = `error: ${String(e.message).slice(0, 120)}`;
      // Couldn't apply what PEAK reported: tell accounting where to press update by hand.
      const where = type === 'quotation' ? 'กด "ดู QT ล่าสุดจาก PEAK" ที่การ์ด QT' : 'กด "↻ อัปเดตจาก PEAK" ที่ INV นั้นในหน้าติดตามหนี้';
      await notify.finance(`⚠️ อัปเดตจาก PEAK ไม่สำเร็จ · ${type} ${d.code || ''} · ${where}`).catch(() => {});
    }
    out.push(r);
    if (logged !== String(r)) await step.saved(String(r));
  }
  // B2B / B2S deal types (lib/dealtype.js), the very last step: slow or cut off, it takes no message and no log with it.
  if (due.events.size) await require('./dealtype').after([...due.events].join(','), due.ids, due.invs);
  return res.status(200).json({ ok: true, results: out });
}

module.exports = { handle, _test: { docsOf, isVoid, isApproved, dmyOf, onQuotation, onInvoice, onReceipt, authorised } };
