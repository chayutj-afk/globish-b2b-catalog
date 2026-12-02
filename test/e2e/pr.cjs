// Purchase requests and reimbursements (api/purchase.js) on the mock. Run after start.sh.
const { call, ok, db, done } = require('./lib.cjs');
const P = require('../../lib/purchase/purchase'), ar = require('../../lib/documents/ar');
const ACCT = 'acct@globish.co.th', LEAD = 'lead@globish.co.th', STAFF = 'staff@globish.co.th', BEE = 'bee@globish.co.th';
const go = (who, body) => call(who, 'POST', '/api/users?view=purchase', body);
const img = { name: 'r.png', type: 'image/png', data: Buffer.from('fake-png').toString('base64') };
const today = () => { const t = new Date(Date.now() + 7 * 3600e3); return t.toISOString().slice(0, 10); };
(async () => {
  let s, j;
  // setup: only accounting
  [s, j] = await go(BEE, { action: 'setup_save', departments: [{ department: 'X' }] }); ok(s === 403, 'sales cannot change the setup');
  [s, j] = await go(ACCT, { action: 'setup_save', departments: [{ department: 'Marketing', managers: 'lead@globish.co.th' }, { department: 'People', managers: '' }, { department: 'Finance & Accounting', managers: 'acct@globish.co.th' }],
    categories: [{ department: '', category: 'Office supplies' }, { department: 'Marketing', category: 'Ads' }, { department: 'Ghost', category: 'x' }] });
  ok(s === 400 && /Ghost/.test(j.error), 'a category for a department that does not exist is refused: ' + j.error);
  [s, j] = await go(ACCT, { action: 'setup_save', departments: [{ department: 'Marketing', managers: 'lead@globish.co.th' }, { department: 'People', managers: '' }, { department: 'Finance & Accounting', managers: 'acct@globish.co.th' }],
    categories: [{ department: '', category: 'Office supplies' }, { department: 'Marketing', category: 'Ads' }, { department: 'People', category: 'Training' }] });
  ok(s === 200 && j.departments === 3 && j.categories === 3, 'accounting saves departments, heads and categories');
  // access
  [s, j] = await call('nobody@globish.co.th', 'GET', '/api/users?view=purchase'); ok(s === 403, 'a person waiting for a role cannot open it (' + s + ')');
  [s, j] = await call(STAFF, 'GET', '/api/users?view=purchase'); ok(s === 200 && j.me.canRequest && !j.me.acct && j.setup.departments.length === 3 && j.setup.round && j.setup.round.pay, 'staff role opens the page and sees the setup and the next pay round ' + JSON.stringify(j.setup && j.setup.round));
  // create: validation
  const base = { action: 'pr_create', department: 'Marketing', businessUnit: 'B2B', budgetCategory: 'Ads', item: 'ไมค์ 2 ตัว', amount: '1,500' };
  [s, j] = await go(STAFF, { ...base, budgetCategory: 'Training' }); ok(s === 400 && /หมวดงบ/.test(j.error), 'a category of another department is refused');
  [s, j] = await go(STAFF, { ...base, department: 'People', budgetCategory: 'Training' }); ok(s === 400 && /หัวหน้าแผนก People/.test(j.error), 'a department without a head cannot take a PR: ' + j.error);
  [s, j] = await go(STAFF, { ...base, businessUnit: 'B2Z' }); ok(s === 400, 'an unknown business unit is refused');
  [s, j] = await go(STAFF, { ...base, amount: '0' }); ok(s === 400, 'no amount is refused');
  // small PR: head → accounting → buy yourself → reimburse
  [s, j] = await go(STAFF, { ...base, file: img }); const pr1 = j.prNo;
  ok(s === 200 && j.status === 'wait_manager', 'staff opens a PR under 2,000: waits for the head ' + (j.error || ''));
  let row = db().PurchaseRequests.find((x) => x.prNo === pr1);
  ok(row && row.route === 'self' && String(row.amount) === '1500' && /^mock:\/\/drive\//.test(row.quoteLink), 'stored with route self, amount and the attachment');
  [s, j] = await go(STAFF, { action: 'pr_acct', prNo: pr1, decision: 'approve' }); ok(s === 403, 'the requester cannot approve as accounting');
  [s, j] = await go(BEE, { action: 'pr_manager', prNo: pr1, decision: 'approve' }); ok(s === 403, 'someone who is not the head cannot approve');
  [s, j] = await go(ACCT, { action: 'pr_acct', prNo: pr1, decision: 'approve' }); ok(s === 409, 'accounting cannot approve before the head');
  [s, j] = await go(STAFF, { action: 'rb_create', prNo: pr1, receiptDate: today(), vendor: 'ร้าน A', docType: P.DOC_TYPES[0], amount: 100, file: img }); ok(s === 409 && /ยังไม่ได้รับอนุมัติ/.test(j.error), 'no reimbursement before the PR is approved');
  [s, j] = await call(LEAD, 'GET', '/api/users?view=purchase'); ok(s === 200 && j.me.manages.includes('Marketing') && j.prs.some((x) => x.prNo === pr1), 'the head sees the PR of their department');
  [s, j] = await call(BEE, 'GET', '/api/users?view=purchase'); ok(s === 200 && !j.prs.some((x) => x.prNo === pr1), 'another salesperson does not see it');
  [s, j] = await go(LEAD, { action: 'pr_manager', prNo: pr1, decision: 'reject' }); ok(s === 400, 'rejecting needs a reason');
  [s, j] = await go(LEAD, { action: 'pr_manager', prNo: pr1, decision: 'approve', budgetCategory: 'Office supplies', note: 'ใช้งบสำนักงาน' }); ok(s === 200 && j.status === 'wait_acct', 'the head approves ' + (j.error || ''));
  row = db().PurchaseRequests.find((x) => x.prNo === pr1); ok(row.budgetCategory === 'Office supplies' && row.managerBy === LEAD, 'and may change the budget category');
  [s, j] = await go(STAFF, { action: 'pr_cancel', prNo: pr1 }); ok(s === 200, 'the requester can still cancel while waiting');
  [s, j] = await go(ACCT, { action: 'pr_acct', prNo: pr1, decision: 'approve' }); ok(s === 409, 'a cancelled PR cannot be approved');
  [s, j] = await go(STAFF, base); const pr2 = j.prNo;
  await go(LEAD, { action: 'pr_manager', prNo: pr2, decision: 'approve' });
  [s, j] = await go(ACCT, { action: 'pr_acct', prNo: pr2, decision: 'approve' }); ok(s === 200 && j.status === 'approved', 'accounting approves');
  [s, j] = await go(ACCT, { action: 'pr_order', prNo: pr2 }); ok(s === 409, 'a PR under 2,000 is not bought by accounting');
  const rb = { action: 'rb_create', prNo: pr2, receiptDate: today(), vendor: 'ร้าน A', docType: P.DOC_TYPES[0], receiptNo: 'INV001', amount: 1000, file: img, proof: img };
  [s, j] = await go(BEE, rb); ok(s === 403, 'only the requester files the reimbursement');
  [s, j] = await go(STAFF, { ...rb, amount: 1600 }); ok(s === 400 && /เหลือเบิกได้ 1,500.00/.test(j.error), 'more than the PR is refused: ' + j.error);
  [s, j] = await go(STAFF, { ...rb, file: null }); ok(s === 400, 'the receipt file is required');
  [s, j] = await go(STAFF, { ...rb, receiptDate: '2020-01-01' }); ok(s === 400 && /ก่อนวันที่ PR อนุมัติ/.test(j.error), 'a receipt dated before the approval is refused');
  [s, j] = await go(STAFF, rb); const rb1 = j.rbNo;
  ok(s === 200 && j.status === 'wait_docs' && j.round && j.late === false, 'staff files a reimbursement; told the cut-off and pay day ' + JSON.stringify(j.round));
  [s, j] = await go(STAFF, { ...rb, amount: 600 }); ok(s === 400 && /เหลือเบิกได้ 500.00/.test(j.error), 'what is left on the PR goes down');
  [s, j] = await go(ACCT, { action: 'rb_paid', rbNos: [rb1] }); ok(s === 409, 'not paid before the originals are checked');
  [s, j] = await go(ACCT, { action: 'rb_return', rbNo: rb1 }); ok(s === 400, 'sending back needs what is wrong');
  [s, j] = await go(ACCT, { action: 'rb_return', rbNo: rb1, note: 'ใบกำกับภาษีไม่มีเลขผู้เสียภาษีบริษัท' }); ok(s === 200 && j.status === 'returned', 'accounting sends the papers back');
  [s, j] = await go(STAFF, { action: 'rb_resubmit', rbNo: rb1, note: 'ขอใบใหม่แล้ว', file: img }); ok(s === 200 && j.status === 'wait_docs', 'the requester sends again');
  [s, j] = await go(ACCT, { action: 'rb_docs', rbNo: rb1 }); const c = P.cycle(ar.todayMs());
  ok(s === 200 && j.payDate === ar.fmt(c.pay), 'originals checked: the pay day of the round is set ' + j.payDate);
  [s, j] = await go(STAFF, { action: 'pr_close', prNo: pr2 }); ok(s === 409, 'a PR with a reimbursement still with accounting cannot be closed yet');
  [s, j] = await go(ACCT, { action: 'rb_paid', rbNos: [rb1] }); ok(s === 200 && j.paid[0] === rb1, 'accounting marks it paid');
  [s, j] = await go(STAFF, { action: 'pr_close', prNo: pr2 }); ok(s === 200 && j.status === 'done', 'then the requester closes the PR');
  row = db().Reimbursements.find((x) => x.rbNo === rb1); ok(row.status === 'paid' && row.paidBy === ACCT && row.budgetCategory === 'Ads' && row.department === 'Marketing', 'stored with the PR department and category');
  // big PR: accounting buys
  [s, j] = await go(STAFF, { ...base, amount: '2000' }); const pr3 = j.prNo; ok(db().PurchaseRequests.find((x) => x.prNo === pr3).route === 'procure', '2,000 exactly goes to accounting to buy');
  await go(LEAD, { action: 'pr_manager', prNo: pr3, decision: 'approve' }); await go(ACCT, { action: 'pr_acct', prNo: pr3, decision: 'approve' });
  [s, j] = await go(STAFF, { ...rb, prNo: pr3, amount: 100 }); ok(s === 409 && /ฝ่ายบัญชีเป็นผู้จัดซื้อ/.test(j.error), 'no reimbursement on a PR accounting buys');
  [s, j] = await go(ACCT, { action: 'pr_order', prNo: pr3, poNo: 'PO-20261200001', actualAmount: '1,980', vendor: 'ร้าน B' }); ok(s === 200 && j.status === 'ordered', 'accounting records the order');
  [s, j] = await go(STAFF, { action: 'pr_receive', prNo: pr3 }); ok(s === 200 && j.status === 'done', 'the requester confirms delivery');
  row = db().PurchaseRequests.find((x) => x.prNo === pr3); ok(row.poNo === 'PO-20261200001' && String(row.actualAmount) === '1980' && row.vendor === 'ร้าน B', 'PO number, actual amount and vendor stored');
  // the head asks for their own department, and accounting rejects
  [s, j] = await go(LEAD, base); const pr4 = j.prNo; ok(s === 200 && j.status === 'wait_acct', 'a head asking for their own department goes straight to accounting');
  [s, j] = await go(LEAD, { action: 'pr_manager', prNo: pr4, decision: 'approve' }); ok(s === 409 || s === 403, 'and cannot approve it as head');
  [s, j] = await go(ACCT, { action: 'pr_acct', prNo: pr4, decision: 'reject', note: 'ไม่มีงบไตรมาสนี้' }); ok(s === 200 && j.status === 'rejected', 'accounting rejects with a reason');
  [s, j] = await go(LEAD, { action: 'pr_cancel', prNo: pr4 }); ok(s === 409, 'a rejected PR cannot be cancelled');
  // late filing rule
  ok(P.late(ar.parseDate('10/11/2026'), ar.parseDate('01/12/2026')) && !P.late(ar.parseDate('26/11/2026'), ar.parseDate('05/12/2026')), 'late rule: month of the receipt, 25th–31st until the 5th');
  const log = db().SyncLog.filter((x) => x[0] !== undefined || true).length; ok(log > 0, 'actions are logged');
  done();
})().catch((e) => { console.error('CRASH', e); ok(false, 'CRASH: ' + e.message); done(); process.exitCode = 1; });
