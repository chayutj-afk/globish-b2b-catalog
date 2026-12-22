// Customer email lists for sending documents: one or more addresses separated by comma, semicolon,
// space or new line. Stored as "a@x.com, b@y.com" (same text as before when there is only one).
const ONE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const MAX_EMAILS = 5;
const MAX_LEN = 600;

const splitEmails = (v) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').split(/[\s,;]+/).filter(Boolean);

// Clean list text: trimmed, duplicates (any case) removed, joined with ", ".
function normEmails(v) {
  const seen = new Set(), out = [];
  for (const e of splitEmails(v)) { const k = e.toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(e); } }
  return out.join(', ').slice(0, MAX_LEN);
}

// At least one address, every address valid, at most MAX_EMAILS.
function emailsOk(v) {
  const list = splitEmails(v);
  return list.length >= 1 && list.length <= MAX_EMAILS && list.every((e) => ONE.test(e));
}

// Why a list is refused ('' when fine or empty): too many addresses, or which ones are malformed.
function emailsWhy(v) {
  const list = splitEmails(normEmails(v));
  if (list.length > MAX_EMAILS) return `ใส่ได้ไม่เกิน ${MAX_EMAILS} อีเมล (ตอนนี้ ${list.length})`;
  const bad = list.filter((e) => !ONE.test(e));
  return bad.length ? 'อีเมลไม่ถูกต้อง: ' + bad.slice(0, 3).join(', ').slice(0, 200) : '';
}
const emailsMsg = (v, base) => (emailsWhy(v) ? `${base} · ${emailsWhy(v)}` : base);

// PEAK's contact has one email field: use the first address.
const firstEmail = (v) => splitEmails(v)[0] || '';

module.exports = { MAX_EMAILS, splitEmails, normEmails, emailsOk, emailsWhy, emailsMsg, firstEmail };
