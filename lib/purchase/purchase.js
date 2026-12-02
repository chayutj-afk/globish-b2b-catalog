'use strict';
// Purchase requests (PR) and reimbursements: the accounting team's expense policy (Dec 2026).
//   1. Every expense needs a PR approved before anything is bought: the department head first, then accounting.
//   2. 2,000 baht or more (VAT included): accounting buys it.
//   3. Under 2,000: the requester buys it, keeps the company receipt / tax invoice and proof of payment, files a
//      reimbursement and hands the originals to accounting. No originals or incomplete papers → not paid.
//   Accounting closes the paperwork on the 1st and 3rd Wednesday of the month and pays on the 2nd and 4th Tuesday.
const ar = require('../documents/ar');

const THRESHOLD = 2000;
const BU = ['B2B', 'B2C Premium', 'B2C Mao Mao', 'Shared Service'];
// The two Google Forms this replaces listed slightly different departments; this is both lists together.
const DEPARTMENTS = ['Corporate Sales', 'B2C Sales', 'Marketing', 'RevOps', 'Product', 'Product Operation', 'Service Operation',
  'PO (Product Owner)', 'People', 'Tech/IT', 'Finance & Accounting', 'Executive'];
const DOC_TYPES = ['ใบเสร็จรับเงิน/ใบกำกับภาษี', 'ใบเสร็จรับเงิน', 'ใบสำคัญรับเงิน', 'ใบแทนใบเสร็จรับเงิน'];
const DOCS_FOLDER = 'https://drive.google.com/drive/folders/1JsEbreQTwpsn0utRYOrxp0OxmXEEr-__?usp=drive_link';

const PR_STATUS = {
  wait_manager: 'รอหัวหน้าแผนกอนุมัติ', wait_acct: 'รอบัญชีอนุมัติ', approved: 'อนุมัติแล้ว', ordered: 'บัญชีสั่งซื้อแล้ว',
  done: 'เสร็จแล้ว', rejected: 'ไม่อนุมัติ', cancelled: 'ยกเลิก',
};
const RB_STATUS = { wait_docs: 'รอส่งเอกสารตัวจริง', docs_ok: 'เอกสารครบ รอรอบจ่าย', paid: 'จ่ายคืนแล้ว', returned: 'เอกสารไม่ครบ ส่งกลับให้แก้', rejected: 'ไม่จ่ายคืน' };
const RB_LIVE = new Set(['wait_docs', 'docs_ok', 'paid', 'returned']);

const route = (amount) => (Number(amount) >= THRESHOLD ? 'procure' : 'self');
const DAY = 86400e3;
// The n-th given weekday (0 = Sunday) of a month, as a UTC-midnight ms.
const nthWeekday = (y, m, wd, n) => { const first = Date.UTC(y, m, 1); const off = (wd - new Date(first).getUTCDay() + 7) % 7; return first + (off + (n - 1) * 7) * DAY; };
// Papers handed in on `ms`: the first cut-off on or after that day, and the pay day after it.
function cycle(ms) {
  const d = new Date(ms);
  for (let k = 0; k < 3; k++) {
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + k;
    for (const n of [1, 3]) {
      const cut = nthWeekday(y, m, 3, n);
      if (cut < ms) continue;
      const pays = [nthWeekday(y, m, 2, 2), nthWeekday(y, m, 2, 4), nthWeekday(y, m + 1, 2, 2)];
      return { cutoff: cut, pay: pays.find((p) => p > cut) };
    }
  }
  return null;
}
// A reimbursement belongs to the month on its receipt; paid on the 25th-31st it may be filed until the 5th of the next month.
function deadline(receiptMs) {
  const d = new Date(receiptMs), y = d.getUTCFullYear(), m = d.getUTCMonth();
  return d.getUTCDate() >= 25 ? Date.UTC(y, m + 1, 5) : Date.UTC(y, m + 1, 0);
}
const late = (receiptMs, filedMs) => receiptMs !== null && filedMs !== null && filedMs > deadline(receiptMs);

const splitEmails = (s) => String(s || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => /@/.test(x));
const deptRow = (depts, name) => depts.find((d) => String(d.department).trim().toLowerCase() === String(name || '').trim().toLowerCase());
const managersOf = (depts, name) => { const d = deptRow(depts, name); return d ? splitEmails(d.managers) : []; };
const isActive = (r) => !/^(no|false|0|ปิด)$/i.test(String(r.active || '').trim());
// Categories for one department: its own plus those listed for every department (blank department).
const categoriesFor = (cats, dept) => cats.filter((c) => isActive(c) && (!String(c.department || '').trim() || String(c.department).trim().toLowerCase() === String(dept || '').trim().toLowerCase())).map((c) => String(c.category).trim()).filter(Boolean);
// What is already claimed against a PR (every reimbursement that is not rejected).
const claimed = (rbs, prNo) => Math.round(rbs.filter((r) => r.prNo === prNo && RB_LIVE.has(r.status)).reduce((t, r) => t + ar.num(r.amount), 0) * 100) / 100;

module.exports = { THRESHOLD, BU, DEPARTMENTS, DOC_TYPES, DOCS_FOLDER, PR_STATUS, RB_STATUS, RB_LIVE, route, cycle, deadline, late, splitEmails, deptRow, managersOf, isActive, categoriesFor, claimed };
