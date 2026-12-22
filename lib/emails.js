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

// PEAK's contact has one email field: use the first address.
const firstEmail = (v) => splitEmails(v)[0] || '';

module.exports = { MAX_EMAILS, splitEmails, normEmails, emailsOk, firstEmail };
