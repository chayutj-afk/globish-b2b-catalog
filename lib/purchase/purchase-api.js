'use strict';
// Purchase requests (PR) and reimbursements, for everyone at Globish. Rules: lib/purchase/purchase.js.
// Served as /api/users?view=purchase (api/users.js hands the request here): the Hobby plan allows 12 functions.
//   GET                      → the lists this person may see, the departments / categories, the next pay round
//   POST action=…            → pr_create, pr_cancel, pr_manager, pr_acct, pr_order, pr_receive, pr_close,
//                              rb_create, rb_resubmit, rb_docs, rb_return, rb_reject, rb_paid, setup_save
// Nothing here talks to PEAK: accounting raises the PO / books the expense in PEAK as before.
const crypto = require('crypto');
const { checkOrigin, sendError } = require('../core/session');
const { requireUser, can } = require('../users/users');
const hub = require('../core/hub');
const drive = require('../core/drive');
const notify = require('../core/notify');
const ar = require('../documents/ar');
const P = require('./purchase');

const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
const num = (v) => Number(String(v ?? '').replace(/,/g, ''));
const dmy = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const money = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lc = (s) => String(s || '').trim().toLowerCase();
const newId = (p) => { const t = new Date(Date.now() + 7 * 3600e3); const z = (x) => String(x).padStart(2, '0'); return `${p}-${String(t.getUTCFullYear()).slice(2)}${z(t.getUTCMonth() + 1)}${z(t.getUTCDate())}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`; };
const isAcct = (u) => can(u, 'approve');
const strip = ({ _row, ...r }) => r;

async function load() {
  const [prs, rbs, depts, cats] = await Promise.all([hub.readTable('PurchaseRequests'), hub.readTable('Reimbursements'), hub.readTable('Departments'), hub.readTable('BudgetCategories')]);
  return { prs, rbs, depts, cats };
}
const managesOf = (depts, email) => depts.filter((d) => P.isActive(d) && P.splitEmails(d.managers).includes(lc(email))).map((d) => d.department);
const findPr = (prs, no) => { const r = prs.find((x) => x.prNo === String(no || '').trim()); if (!r) throw bad('ไม่พบ PR นี้', 404); return r; };
const findRb = (rbs, no) => { const r = rbs.find((x) => x.rbNo === String(no || '').trim()); if (!r) throw bad('ไม่พบรายการเบิกคืนนี้', 404); return r; };
const need = (ok, m, status = 403) => { if (!ok) throw bad(m, status); };
const state = (r, ...ok) => need(ok.includes(r.status), `ทำไม่ได้: สถานะตอนนี้คือ "${P.PR_STATUS[r.status] || P.RB_STATUS[r.status] || r.status}"`, 409);

async function list(req, res, user) {
  const { prs, rbs, depts, cats } = await load();
  const acct = isAcct(user), mine = lc(user.email), manages = managesOf(depts, mine).map(lc);
  const seesPr = (r) => acct || lc(r.requestedBy) === mine || manages.includes(lc(r.department));
  const visPr = prs.filter(seesPr), keep = new Set(visPr.map((r) => r.prNo));
  const out = visPr.reverse().slice(0, acct ? 2000 : 500).map((r) => ({ ...strip(r), claimed: P.claimed(rbs, r.prNo) }));
  const outRb = rbs.filter((r) => acct || lc(r.requestedBy) === mine || keep.has(r.prNo)).reverse().slice(0, acct ? 2000 : 500).map(strip);
  const now = P.cycle(ar.todayMs());
  res.status(200).json({ ok: true, me: { email: user.email, name: user.name, acct, manages: managesOf(depts, mine), canRequest: can(user, 'pr') },
    prs: out, rbs: outRb, uploads: drive.enabled(),
    setup: { departments: depts.map(strip), categories: cats.map(strip), bu: P.BU, docTypes: P.DOC_TYPES, threshold: P.THRESHOLD, docsFolder: P.DOCS_FOLDER,
      defaults: P.DEPARTMENTS, round: now && { cutoff: ar.fmt(now.cutoff), pay: ar.fmt(now.pay) } } });
}

// ── PR ────────────────────────────────────────────────────────────────────────
async function prCreate(b, user) {
  need(can(user, 'pr'), 'ไม่มีสิทธิ์ขอซื้อ');
  const { depts, cats } = await load();
  const r = { department: text(b.department, 80), businessUnit: text(b.businessUnit, 40), budgetCategory: text(b.budgetCategory, 120), item: text(b.item, 200),
    detail: text(b.detail, 2000), vendor: text(b.vendor, 200), amount: Math.round(num(b.amount) * 100) / 100, neededBy: text(b.neededBy, 10), note: text(b.note, 1000) };
  const d = P.deptRow(depts, r.department);
  need(d && P.isActive(d), 'เลือกแผนก', 400);
  r.department = d.department;
  need(P.BU.includes(r.businessUnit), 'เลือก Business Unit', 400);
  const allowed = P.categoriesFor(cats, r.department);
  need(allowed.includes(r.budgetCategory), allowed.length ? 'เลือกหมวดงบ (Budget Category) ตามที่หัวหน้าแผนกบอก' : `ยังไม่ได้ตั้งหมวดงบของแผนก ${r.department} แจ้งฝ่ายบัญชี`, 400);
  need(r.item, 'ใส่สิ่งที่ต้องการซื้อ / จ้าง', 400);
  need(r.amount > 0 && r.amount < 1e9, 'ใส่ราคาโดยประมาณ (รวม VAT)', 400);
  need(!r.neededBy || dmy(r.neededBy), 'วันที่ต้องการใช้ไม่ถูกต้อง', 400);
  const managers = P.managersOf(depts, r.department);
  need(managers.length, `ยังไม่ได้ตั้งหัวหน้าแผนก ${r.department} แจ้งฝ่ายบัญชีให้ตั้งในหน้านี้ (แท็บตั้งค่า)`, 400);
  const self = managers.includes(lc(user.email)); // the head asks for their own department: the head step is theirs already
  const prNo = newId('PR'), at = hub.sheetDateTime();
  const quoteLink = b.file ? await drive.upload(b.file, { kind: 'expense', docNo: prNo, company: r.vendor || r.item, ref: 'PR' }) : '';
  await hub.appendRows('PurchaseRequests', [{ prNo, createdAt: at, requestedBy: user.email, requesterName: user.name, ...r, neededBy: dmy(r.neededBy), quoteLink,
    route: P.route(r.amount), status: self ? 'wait_acct' : 'wait_manager', managerBy: self ? user.email : '', managerAt: self ? at : '', managerNote: self ? 'หัวหน้าแผนกขอเอง' : '',
    acctBy: '', acctAt: '', acctNote: '', poNo: '', orderedAt: '', actualAmount: '', receivedAt: '', updatedAt: at }]);
  await Promise.all([hub.log('purchase', 'pr_created', prNo, `${user.email} · ${r.department} · ${r.item} · ${r.amount}`),
    self ? notify.finance(`🛒 PR ${prNo} รอบัญชีอนุมัติ · ${notify.co(r.item)} · ${money(r.amount)} บาท · ${r.department} · โดย ${user.name}`).catch(() => null) : null]);
  return { prNo, status: self ? 'wait_acct' : 'wait_manager', managers };
}
async function prCancel(b, user) {
  const { prs } = await load(), r = findPr(prs, b.prNo);
  need(lc(r.requestedBy) === lc(user.email), 'ยกเลิกได้เฉพาะ PR ของตัวเอง');
  state(r, 'wait_manager', 'wait_acct');
  await hub.updateRow('PurchaseRequests', r._row, { status: 'cancelled', note: text(b.note, 500) || r.note, updatedAt: hub.sheetDateTime() });
  await hub.log('purchase', 'pr_cancelled', r.prNo, user.email);
  return { prNo: r.prNo, status: 'cancelled' };
}
async function prManager(b, user) {
  const { prs, depts, cats } = await load(), r = findPr(prs, b.prNo);
  need(P.managersOf(depts, r.department).includes(lc(user.email)), `อนุมัติได้เฉพาะหัวหน้าแผนก ${r.department}`);
  need(lc(r.requestedBy) !== lc(user.email), 'อนุมัติ PR ของตัวเองไม่ได้');
  state(r, 'wait_manager');
  const yes = b.decision === 'approve', note = text(b.note, 1000), at = hub.sheetDateTime();
  need(yes || note, 'ใส่เหตุผลที่ไม่อนุมัติ', 400);
  const patch = { status: yes ? 'wait_acct' : 'rejected', managerBy: user.email, managerAt: at, managerNote: note, updatedAt: at };
  // The head decides the budget category: they may change it when approving.
  const cat = text(b.budgetCategory, 120);
  if (yes && cat && cat !== r.budgetCategory) { need(P.categoriesFor(cats, r.department).includes(cat), 'หมวดงบไม่ถูกต้อง', 400); patch.budgetCategory = cat; }
  await hub.updateRow('PurchaseRequests', r._row, patch);
  await Promise.all([hub.log('purchase', yes ? 'pr_manager_ok' : 'pr_manager_no', r.prNo, `${user.email}${note ? ' · ' + note : ''}`),
    yes ? notify.finance(`🛒 PR ${r.prNo} รอบัญชีอนุมัติ · ${notify.co(r.item)} · ${money(r.amount)} บาท · ${r.department} · หัวหน้าอนุมัติแล้ว (${user.name})`).catch(() => null) : null]);
  return { prNo: r.prNo, status: patch.status };
}
async function prAcct(b, user) {
  need(isAcct(user), 'อนุมัติได้เฉพาะฝ่ายบัญชี');
  const { prs } = await load(), r = findPr(prs, b.prNo);
  state(r, 'wait_acct');
  const yes = b.decision === 'approve', note = text(b.note, 1000), at = hub.sheetDateTime();
  need(yes || note, 'ใส่เหตุผลที่ไม่อนุมัติ', 400);
  await hub.updateRow('PurchaseRequests', r._row, { status: yes ? 'approved' : 'rejected', acctBy: user.email, acctAt: at, acctNote: note, updatedAt: at });
  await hub.log('purchase', yes ? 'pr_approved' : 'pr_rejected', r.prNo, `${user.email}${note ? ' · ' + note : ''}`);
  return { prNo: r.prNo, status: yes ? 'approved' : 'rejected' };
}
async function prOrder(b, user) {
  need(isAcct(user), 'บันทึกการสั่งซื้อได้เฉพาะฝ่ายบัญชี');
  const { prs } = await load(), r = findPr(prs, b.prNo);
  need(r.route === 'procure', `PR นี้ต่ำกว่า ${money(P.THRESHOLD)} บาท ผู้ขอซื้อเอง`, 409);
  state(r, 'approved');
  const actual = b.actualAmount === '' || b.actualAmount === undefined ? '' : Math.round(num(b.actualAmount) * 100) / 100;
  need(actual === '' || (actual > 0 && actual < 1e9), 'ยอดที่สั่งซื้อจริงไม่ถูกต้อง', 400);
  const at = hub.sheetDateTime();
  await hub.updateRow('PurchaseRequests', r._row, { status: 'ordered', poNo: text(b.poNo, 40), vendor: text(b.vendor, 200) || r.vendor, actualAmount: actual, orderedAt: at,
    acctNote: text(b.note, 1000) || r.acctNote, updatedAt: at });
  await hub.log('purchase', 'pr_ordered', r.prNo, `${user.email} · PO ${text(b.poNo, 40) || '-'}`);
  return { prNo: r.prNo, status: 'ordered' };
}
async function prReceive(b, user) {
  const { prs } = await load(), r = findPr(prs, b.prNo);
  need(isAcct(user) || lc(r.requestedBy) === lc(user.email), 'บันทึกได้เฉพาะผู้ขอหรือฝ่ายบัญชี');
  state(r, 'ordered');
  const at = hub.sheetDateTime();
  await hub.updateRow('PurchaseRequests', r._row, { status: 'done', receivedAt: at, updatedAt: at });
  await hub.log('purchase', 'pr_received', r.prNo, user.email);
  return { prNo: r.prNo, status: 'done' };
}
// A PR the requester bought themselves stays open for more receipts until someone closes it.
async function prClose(b, user) {
  const { prs, rbs } = await load(), r = findPr(prs, b.prNo);
  need(isAcct(user) || lc(r.requestedBy) === lc(user.email), 'ปิดได้เฉพาะผู้ขอหรือฝ่ายบัญชี');
  state(r, 'approved');
  need(r.route === 'self', 'PR ที่บัญชีจัดซื้อ ปิดด้วยการบันทึกว่าได้รับของแล้ว', 409);
  need(!rbs.some((x) => x.prNo === r.prNo && ['wait_docs', 'docs_ok', 'returned'].includes(x.status)), 'ยังมีรายการเบิกคืนของ PR นี้ที่ยังไม่จบ', 409);
  await hub.updateRow('PurchaseRequests', r._row, { status: 'done', note: text(b.note, 500) || r.note, updatedAt: hub.sheetDateTime() });
  await hub.log('purchase', 'pr_closed', r.prNo, user.email);
  return { prNo: r.prNo, status: 'done' };
}

// ── Reimbursements ────────────────────────────────────────────────────────────
async function rbCreate(b, user) {
  const { prs, rbs } = await load(), pr = findPr(prs, b.prNo);
  need(lc(pr.requestedBy) === lc(user.email), 'เบิกคืนได้เฉพาะ PR ของตัวเอง');
  need(pr.status === 'approved', `PR ${pr.prNo} ยังไม่ได้รับอนุมัติครบ (${P.PR_STATUS[pr.status] || pr.status}) ซื้อก่อน PR อนุมัติ บัญชีจะไม่จ่ายคืน`, 409);
  need(pr.route === 'self', `PR ${pr.prNo} มูลค่า ${money(pr.amount)} บาท ฝ่ายบัญชีเป็นผู้จัดซื้อ จึงเบิกคืนไม่ได้`, 409);
  const r = { receiptDate: text(b.receiptDate, 10), vendor: text(b.vendor, 200), docType: text(b.docType, 60), receiptNo: text(b.receiptNo, 60),
    amount: Math.round(num(b.amount) * 100) / 100, note: text(b.note, 1000) };
  const rd = ar.parseDate(dmy(r.receiptDate));
  need(rd !== null && rd <= ar.todayMs(), 'ใส่วันที่ในใบเสร็จ', 400);
  need(rd >= ar.parseDate(String(pr.acctAt || pr.createdAt).slice(0, 10)), `วันที่ในใบเสร็จต้องไม่ก่อนวันที่ PR อนุมัติ (${String(pr.acctAt).slice(0, 10)})`, 400);
  need(r.vendor, 'ใส่ชื่อร้าน / ผู้ขาย', 400);
  need(P.DOC_TYPES.includes(r.docType), 'เลือกประเภทเอกสาร', 400);
  need(r.amount > 0, 'ใส่ยอดตามใบเสร็จ', 400);
  const left = Math.round((ar.num(pr.amount) - P.claimed(rbs, pr.prNo)) * 100) / 100;
  need(r.amount <= left + 0.001, `ยอดเกิน PR: PR ${pr.prNo} เหลือเบิกได้ ${money(left)} บาท ถ้าใช้เกินต้องขอ PR เพิ่ม`, 400);
  need(b.file, 'แนบรูปใบเสร็จ / ใบกำกับภาษี', 400);
  const rbNo = newId('RB'), at = hub.sheetDateTime();
  const receiptLink = await drive.upload(b.file, { kind: 'expense', docNo: rbNo, company: r.vendor, ref: pr.prNo });
  const payProofLink = b.proof ? await drive.upload(b.proof, { kind: 'expense', docNo: rbNo, company: r.vendor, ref: 'proof' }) : '';
  const late = P.late(rd, ar.todayMs());
  await hub.appendRows('Reimbursements', [{ rbNo, createdAt: at, requestedBy: user.email, requesterName: user.name, prNo: pr.prNo, department: pr.department, businessUnit: pr.businessUnit,
    budgetCategory: pr.budgetCategory, ...r, receiptDate: dmy(r.receiptDate), receiptLink, payProofLink, status: 'wait_docs', late: late ? 'yes' : '',
    docsBy: '', docsAt: '', cutoffDate: '', payDate: '', paidBy: '', paidAt: '', acctNote: '', updatedAt: at }]);
  await Promise.all([hub.log('purchase', 'rb_created', rbNo, `${user.email} · ${pr.prNo} · ${r.amount}${late ? ' · ส่งเกินกำหนด' : ''}`),
    notify.finance(`🧾 เบิกคืน ${rbNo} (PR ${pr.prNo}) · ${notify.co(r.vendor)} · ${money(r.amount)} บาท · โดย ${user.name} · รอเอกสารตัวจริง${late ? ' · ⚠️ ส่งเกินกำหนดของเดือนในใบเสร็จ' : ''}`).catch(() => null)]);
  const c = P.cycle(ar.todayMs());
  return { rbNo, status: 'wait_docs', late, round: c && { cutoff: ar.fmt(c.cutoff), pay: ar.fmt(c.pay) } };
}
async function rbResubmit(b, user) {
  const { rbs } = await load(), r = findRb(rbs, b.rbNo);
  need(lc(r.requestedBy) === lc(user.email), 'ส่งใหม่ได้เฉพาะรายการของตัวเอง');
  state(r, 'returned');
  const at = hub.sheetDateTime(), patch = { status: 'wait_docs', note: text(b.note, 1000) || r.note, updatedAt: at };
  if (b.file) patch.receiptLink = await drive.upload(b.file, { kind: 'expense', docNo: r.rbNo, company: r.vendor, ref: 'resend' });
  await hub.updateRow('Reimbursements', r._row, patch);
  await Promise.all([hub.log('purchase', 'rb_resubmitted', r.rbNo, user.email),
    notify.finance(`🧾 เบิกคืน ${r.rbNo} แก้เอกสารแล้ว ส่งกลับมาใหม่ · ${money(r.amount)} บาท · โดย ${user.name}`).catch(() => null)]);
  return { rbNo: r.rbNo, status: 'wait_docs' };
}
async function rbDocs(b, user) {
  need(isAcct(user), 'บันทึกได้เฉพาะฝ่ายบัญชี');
  const { rbs } = await load(), r = findRb(rbs, b.rbNo);
  state(r, 'wait_docs', 'returned');
  const today = ar.todayMs(), c = P.cycle(today), at = hub.sheetDateTime();
  await hub.updateRow('Reimbursements', r._row, { status: 'docs_ok', docsBy: user.email, docsAt: at, cutoffDate: ar.fmt(c.cutoff), payDate: ar.fmt(c.pay), acctNote: text(b.note, 1000) || r.acctNote, updatedAt: at });
  await hub.log('purchase', 'rb_docs_ok', r.rbNo, `${user.email} · จ่าย ${ar.fmt(c.pay)}`);
  return { rbNo: r.rbNo, status: 'docs_ok', payDate: ar.fmt(c.pay) };
}
async function rbReturn(b, user, reject) {
  need(isAcct(user), 'บันทึกได้เฉพาะฝ่ายบัญชี');
  const { rbs } = await load(), r = findRb(rbs, b.rbNo);
  state(r, 'wait_docs', 'docs_ok', ...(reject ? ['returned'] : []));
  const note = text(b.note, 1000);
  need(note, reject ? 'ใส่เหตุผลที่ไม่จ่ายคืน' : 'ใส่ว่าเอกสารขาด / ผิดตรงไหน', 400);
  await hub.updateRow('Reimbursements', r._row, { status: reject ? 'rejected' : 'returned', acctNote: note, cutoffDate: '', payDate: '', updatedAt: hub.sheetDateTime() });
  await hub.log('purchase', reject ? 'rb_rejected' : 'rb_returned', r.rbNo, `${user.email} · ${note}`);
  return { rbNo: r.rbNo, status: reject ? 'rejected' : 'returned' };
}
async function rbPaid(b, user) {
  need(isAcct(user), 'บันทึกได้เฉพาะฝ่ายบัญชี');
  const nos = (Array.isArray(b.rbNos) ? b.rbNos : [b.rbNo]).map((x) => String(x || '').trim()).filter(Boolean);
  need(nos.length && nos.length <= 200, 'เลือกรายการที่จ่ายแล้ว', 400);
  const { rbs } = await load(), at = hub.sheetDateTime(), done = [];
  for (const no of nos) {
    const r = findRb(rbs, no);
    state(r, 'docs_ok');
    await hub.updateRow('Reimbursements', r._row, { status: 'paid', paidBy: user.email, paidAt: at, updatedAt: at });
    done.push(r.rbNo);
  }
  await hub.log('purchase', 'rb_paid', done.join(','), `${user.email} · ${done.length} รายการ`);
  return { paid: done };
}

// ── Setup (accounting): departments + their heads, budget categories ─────────────
async function setupSave(b, user) {
  need(isAcct(user), 'ตั้งค่าได้เฉพาะฝ่ายบัญชี');
  const depts = (Array.isArray(b.departments) ? b.departments : []).map((d) => ({ department: text(d.department, 80), managers: P.splitEmails(d.managers).join(', '), active: d.active === false || d.active === 'no' ? 'no' : 'yes', note: text(d.note, 300) })).filter((d) => d.department);
  const cats = (Array.isArray(b.categories) ? b.categories : []).map((c) => ({ department: text(c.department, 80), category: text(c.category, 120), active: c.active === false || c.active === 'no' ? 'no' : 'yes', note: text(c.note, 300) })).filter((c) => c.category);
  need(depts.length, 'ต้องมีอย่างน้อยหนึ่งแผนก', 400);
  const names = new Set(depts.map((d) => lc(d.department)));
  need(names.size === depts.length, 'ชื่อแผนกซ้ำกัน', 400);
  const stray = cats.find((c) => c.department && !names.has(lc(c.department)));
  need(!stray, `หมวดงบ "${stray && stray.category}" อ้างแผนก "${stray && stray.department}" ที่ไม่มีในรายการ`, 400);
  const bad1 = depts.find((d) => P.splitEmails(d.managers).some((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)));
  need(!bad1, `อีเมลหัวหน้าแผนก ${bad1 && bad1.department} ไม่ถูกต้อง`, 400);
  await hub.replaceTable('Departments', depts);
  await hub.replaceTable('BudgetCategories', cats);
  await hub.log('purchase', 'setup_saved', '', `${user.email} · ${depts.length} แผนก · ${cats.length} หมวดงบ`);
  return { departments: depts.length, categories: cats.length };
}

const ACTIONS = { pr_create: prCreate, pr_cancel: prCancel, pr_manager: prManager, pr_acct: prAcct, pr_order: prOrder, pr_receive: prReceive, pr_close: prClose,
  rb_create: rbCreate, rb_resubmit: rbResubmit, rb_docs: rbDocs, rb_return: (b, u) => rbReturn(b, u, false), rb_reject: (b, u) => rbReturn(b, u, true), rb_paid: rbPaid, setup_save: setupSave };

// Called from api/users.js, already inside hub.scope.
async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const user = await requireUser(req);
    if (req.method === 'GET') {
      if (!can(user, 'pr') && !isAcct(user)) throw bad('ไม่มีสิทธิ์ใช้หน้าขอซื้อ / เบิกคืน', 403);
      return await list(req, res, user);
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
    checkOrigin(req);
    const b = req.body || {}, fn = ACTIONS[String(b.action || '')];
    if (!fn) throw bad('ไม่รู้จักคำสั่งนี้');
    res.status(200).json({ ok: true, ...(await fn(b, user)) });
  } catch (e) {
    sendError(res, e);
  }
}
module.exports = { handle, ACTIONS };
