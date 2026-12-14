// QT Draft in PEAK straight from the app, the moment accounting approves a request.
//
// Rules (the scheduled PEAK sync that used to share them was turned off on 14/12/2026):
//   contact by 13-digit tax ID + branch (exactly one match, and the same code the request named);
//   none + new-customer details on the request → the contact is created in PEAK first
//   every line has a PEAK service code; PEAK takes the account code from the service
//   taxStatus 1 for VAT-inclusive requests (Requests AG = incl), WHT on the pre-VAT part
//   tags = [Opportunity ID, Request ID]; classification G012 / G013 / G014 like the sync
//   verify amounts and that every line's account code = its service's sellAccount
//
// Lines with a sales note or a freebie get their description from the Claude API (lib/catalog/describe.js)
// before the Draft is made. Without ANTHROPIC_API_KEY (defer 'nokey') or if the API fails (defer 'notes')
// the request stays "approved"; accounting presses retry once the key is set / the API is back.
//
// Once PEAK has made the Draft, every later failure keeps its number on the request (qt_error), so a
// retry can never make a second Draft for the same request.
//
// Returns { fields } to write on the Requests row, or { defer: reason } to leave it approved.

const peak = require('../core/peak');
const newcontact = require('./newcontact');
const describe = require('../catalog/describe');
const hub = require('../core/hub');

const num = (x) => Number(String(x ?? '').replace(/,/g, '')) || 0;
const r2 = (n) => Math.round(n * 100) / 100;
const isoOf = (dmy) => { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(String(dmy || '')); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : ''; };


// PEAK problems that a later retry may fix (network, rate limit, PEAK 5xx) vs. ones a person must fix.
const transient = (e) => e && (e.rateLimited || /PEAK 5\d\d|fetch failed|ECONN|ETIMEDOUT|network|aborted/i.test(String(e.message)) || e.status === 503);

async function sellAccounts(products) {
  const out = new Map();
  for (const p of products) {
    if (!p.productId || out.has(p.productId)) continue;
    const s = await peak.getService(p.productId);
    out.set(p.productId, s ? String(s.sellAccount || '') : '');
  }
  return out;
}

// Lines whose account code differs from the service's sellAccount, as Thai text ('' when all match).
async function accountProblems(q) {
  const products = (q && q.products) || [];
  const acc = await sellAccounts(products);
  return products.map((p, i) => ({ p, i, want: acc.get(p.productId) }))
    .filter(({ p, want }) => p.productCode && want && String(p.accountCode) !== want)
    .map(({ p, i, want }) => `บรรทัด ${i + 1} ${p.productCode} ได้ ${p.accountCode} ควรเป็น ${want}`).join(' · ');
}

// Classification (rules in lib/core/classrules.js) on a PEAK document (101 QT, 102 INV, 103 RT) from the request's segment and seller.
// Returns notes for accounting; a failed tag never stops the document.
async function classifyDoc(id, type, row, users) {
  const notes = [];
  const classrules = require('../core/classrules');
  const rules = await classrules.load(users);
  const { tags, missing } = classrules.pick(rules, row, row.requestedBy);
  // Items accounting removed in PEAK are skipped (and said), not sent.
  const groups = await classrules.peakGroups().catch(() => null);
  for (const [g, v] of tags) {
    const grp = groups && groups.find((x) => x.code === g);
    if (groups && (!grp || !grp.items.some((i) => i.code === v))) { notes.push(`ไม่ได้ติด ${g}: ไม่พบ ${v} ใน PEAK (แก้ที่ /users)`); continue; }
    try { await peak.classify(id, type, g, v); } catch (e) { notes.push(`ติด ${g} ไม่สำเร็จ: ${String(e.message).slice(0, 80)}`); }
  }
  for (const g of missing) {
    const name = (groups && (groups.find((x) => x.code === g) || {}).name) || g;
    notes.push(`ไม่ได้ติด ${name} (ยังไม่ตั้งรายเซลใน /users)`);
  }
  return notes;
}

async function createForRequest(row, allLines, users) {
  const lines = allLines.filter((l) => l.requestId === row.requestId).sort((a, b) => num(a.line) - num(b.line));
  if (!lines.length) return { defer: 'ไม่พบรายการในคำขอ' };
  const incl = row.vatMode ? row.vatMode === 'incl' : ['B2C', 'B2E', 'MaoMao', 'Others'].includes(row.segment);
  const notes = [];

  // 1. Contact: exactly one PEAK contact with this tax ID + branch. None, and Sales gave the new customer's
  //    details (AL) → create it in PEAK now (accounting has just approved the request).
  let contacts = await peak.findContacts(row.taxId, row.branch || '00000');
  let created = null;
  if (!contacts.length) {
    const nc = newcontact.parse(row.newContact);
    if (!nc) return { fields: { status: 'needs_contact', peakNote: `ไม่พบลูกค้าเลขภาษี ${row.taxId} สาขา ${row.branch || '00000'} ใน PEAK และคำขอไม่มีข้อมูลลูกค้าใหม่ ให้ฝ่ายบัญชีสร้างลูกค้าก่อน แล้วกดสร้างใหม่` } };
    created = await newcontact.createCoded(peak, require('../core/hub'), newcontact.toPeak(nc, row), row.segment);
    contacts = [{ code: created.code, name: created.name, branchCode: row.branch || '00000' }];
    notes.push(`สร้างลูกค้าใหม่ใน PEAK ${created.code}`);
  }
  if (contacts.length !== 1) {
    return { fields: { status: 'needs_contact', peakNote: `PEAK มีลูกค้าเลขภาษีนี้ ${contacts.length} รหัส (${contacts.map((c) => c.code).join(', ')}) ให้ฝ่ายบัญชีปิดรหัสที่ซ้ำ แล้วกดสร้างใหม่` } };
  }
  const contact = contacts[0];
  if (row.clientCode && row.clientCode !== contact.code) {
    return { fields: { status: 'needs_contact', peakNote: `รหัสลูกค้าในคำขอ (${row.clientCode}) ไม่ตรงกับ PEAK (${contact.code}) สำหรับเลขภาษีนี้` } };
  }
  const who = created || !row.clientCode ? { clientCode: contact.code } : {};
  // A sales note / freebie not yet woven into the description: Claude API writes it now
  // (ANTHROPIC_API_KEY set); otherwise the request waits for a retry.
  const todo = lines.filter((l) => (l.salesNote || l.freebie) && !l.qtDescription);
  if (todo.length) {
    if (!describe.enabled()) return { defer: 'nokey', fields: who, notes };
    try {
      for (const l of todo) {
        const d = await describe.describeLine({ base: l.description, note: l.salesNote, freebie: l.freebie, lang: row.docLang });
        if (!d.ok) return { fields: { ...who, status: 'needs_review', peakNote: `คำอธิบายเพิ่มเติมบรรทัด ${l.line}: ${d.reason} ให้เซลแก้คำขอแล้วส่งใหม่` } };
        l.qtDescription = d.description;
        if (l._row) await hub.updateRow('RequestLines', l._row, { qtDescription: d.description });
      }
    } catch (e) {
      return { defer: 'notes', fields: who, notes: [...notes, `Claude API ใช้ไม่ได้ (${String(e.message).slice(0, 80)})`] };
    }
  }

  // 2. Every line needs a PEAK service code.
  const noCode = lines.filter((l) => !l.peakServiceCode);
  if (noCode.length) {
    return { fields: { status: 'needs_service_code', peakNote: `ยังไม่มีรหัสบริการ PEAK: ${noCode.map((l) => `บรรทัด ${l.line} ${l.packageId || l.keyHS || l.description}`.slice(0, 80)).join(' · ')}` } };
  }

  // 3. Build and create the Draft.
  const wht = String(row.whtRate ?? '').trim();
  if (wht === '') notes.push('ไม่ได้ระบุหัก ณ ที่จ่าย ตรวจใน PEAK');
  const qLines = lines.map((l) => ({ ...l, qty: num(l.qty), unitPrice: num(l.unitPrice), discount: num(l.discount), description: l.qtDescription || l.description }));
  const { body } = peak.buildQuotation({
    ...row, clientCode: contact.code, vatMode: incl ? 'incl' : 'excl', whtRate: wht === '' ? 0 : wht,
    wantedQtDate: isoOf(row.wantedQtDate),
  }, qLines, (l) => l.peakServiceCode);
  // A Draft for this request may already be in PEAK: an earlier try whose answer never came back.
  // Use it instead of making a second one. (A failed lookup throws: better to wait than to create blind.)
  let qtc = null;
  const had = await peak.findQuotationByReference(row.requestId, row.voidedQts);
  if (had && /approve|accept/i.test(had.status || '')) {
    // Already approved in PEAK (its approval event passed while the request had no QT number): PEAK wins.
    // Read the full document (a list answer may leave out the lines) so the signature matches later reads.
    const full = (await peak.getQuotation(had.id).catch(() => null)) || had;
    const pre = num(full.preTaxAmount), net = num(full.netAmount);
    await require('./qtlines').syncFromPeak(row.requestId, full).catch(() => null);
    return { fields: { ...who, peakQtNo: had.code, peakQtId: had.id, status: 'qt_approved', qtApprovedAt: hub.sheetDateTime(), ...(full.products ? { qtSig: peak.quotationSig(full) } : {}),
      ...(pre ? { totalPreVat: pre } : {}), ...(net ? { totalInclVat: incl ? net : r2(pre * 1.07) } : {}), ...(full.documentLink ? { peakDocLink: full.documentLink } : {}),
      peakNote: `พบ QT ${had.code} ของคำขอนี้ใน PEAK ซึ่งอนุมัติแล้ว ใช้ใบนั้นและยอดตาม PEAK ไม่ได้สร้างใหม่` }, approvedInPeak: true };
  }
  if (had) { qtc = { id: had.id, code: had.code }; notes.push(`พบ QT ${had.code} ของคำขอนี้ใน PEAK อยู่แล้ว ใช้ใบนั้น ไม่ได้สร้างใหม่`); }
  else {
    try { qtc = await peak.createQuotationDraft(body); } catch (e) {
      // PEAK refused it (429 before processing, a 4xx / validation code): nothing was made, the caller decides.
      if (e.rateLimited || /PEAK [4]\d\d\b|Server ยังไม่ได้ตั้งค่า|PEAK_MODE/.test(String(e.message)) || (e.resCode && String(e.resCode) !== '200' && !/^5/.test(String(e.resCode)))) throw e;
      // Slow / 5xx / connection lost / no document back: PEAK may have made it. Never "approved" (a retry would duplicate).
      return { fields: { ...who, status: 'qt_error', peakNote: `ส่งสร้าง QT ไป PEAK แล้วแต่ไม่ได้คำตอบ (${String(e.message).slice(0, 100)}) PEAK อาจสร้างไปแล้ว ตรวจใน PEAK ว่ามี QT อ้างอิง ${row.requestId} หรือไม่ แล้วกด "แก้แล้ว ให้ระบบสร้าง QT ใหม่" ระบบจะหาใบนั้นใน PEAK ก่อน ถ้ามีจะใช้ใบเดิม` } };
    }
  }
  const base = { ...who, peakQtNo: qtc.code || '', peakQtId: qtc.id || '' };

  // 4. Verify what PEAK made. The Draft exists from here on: any failure (PEAK busy too)
  //      keeps its number on the request as qt_error, never "approved" (a retry would make a second Draft).
  try {
    const q = await peak.getQuotation(qtc.id);
    if (q && q.documentLink) base.peakDocLink = q.documentLink;
    if (q) base.qtSig = peak.quotationSig(q);
    const linesTotal = r2(qLines.reduce((s, l) => s + l.qty * l.unitPrice - l.discount, 0));
    const pre = num(q && q.preTaxAmount), net = num(q && q.netAmount);
    const wantPre = incl ? r2(linesTotal / 1.07) : num(row.totalPreVat);
    const amountOk = incl ? Math.abs(net - (num(row.totalInclVat) || linesTotal)) < 0.01 && Math.abs(pre - wantPre) <= 0.05 : Math.abs(pre - wantPre) < 0.01;
    if (!amountOk) {
      return { fields: { ...base, status: 'qt_error', peakNote: `ยอดใน PEAK ไม่ตรงกับคำขอ: PEAK ก่อน VAT ${pre} / รวม ${net} · คำขอ ก่อน VAT ${wantPre}${incl ? ` / รวม ${num(row.totalInclVat) || linesTotal}` : ''} ตรวจ Draft ${qtc.code}` } };
    }
    const acc = await accountProblems(q);
    if (acc) {
      return { fields: { ...base, status: 'qt_error', peakNote: `รหัสบัญชีไม่ตรงกับบริการ: ${acc} แก้ใน Draft ${qtc.code} แล้วกด "แก้ใน PEAK แล้ว"` } };
    }
  } catch (e) {
    return { fields: { ...base, status: 'qt_error', peakNote: `สร้าง Draft ${qtc.code || ''} ใน PEAK แล้ว แต่ตรวจไม่สำเร็จ (${String(e.message).slice(0, 100)}) ตรวจ Draft และจัดประเภท (G012–G014) ใน PEAK แล้วกด "แก้ใน PEAK แล้ว" ห้ามสร้างใหม่` } };
  }
  // 5. Classification: a failure here keeps the Draft; it is only noted for accounting.
  notes.push(...await classifyDoc(qtc.id, 101, row, users).catch((e) => [`ติดจัดประเภทไม่สำเร็จ (${String(e.message).slice(0, 80)}) ติดเองใน PEAK`]));

  return { fields: { ...base, status: 'qt_draft', peakNote: [`Draft ${qtc.code} รอฝ่ายบัญชีอนุมัติใน PEAK${incl ? ' · ราคารวม VAT' : ''}`, ...notes].join(' · ') } };
}

// The QT's amounts against the request's own totals, as Thai text ('' when they agree).
function amountProblem(q, row) {
  const incl = row.vatMode ? row.vatMode === 'incl' : ['B2C', 'B2E', 'MaoMao', 'Others'].includes(row.segment);
  const pre = num(q && q.preTaxAmount), net = num(q && q.netAmount);
  if (incl) {
    const want = num(row.totalInclVat);
    if (want) return Math.abs(net - want) >= 0.01 ? `PEAK รวม VAT ${net} · คำขอ ${want}` : '';
    const wantPre = num(row.totalPreVat); // older rows without the VAT-inclusive total
    return Math.abs(pre - wantPre) > 0.05 ? `PEAK ก่อน VAT ${pre} · คำขอ ${wantPre}` : '';
  }
  const want = num(row.totalPreVat);
  return Math.abs(pre - want) >= 0.01 ? `PEAK ก่อน VAT ${pre} · คำขอ ${want}` : '';
}

module.exports = { createForRequest, accountProblems, amountProblem, classifyDoc, transient };
