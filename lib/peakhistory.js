// PEAK INVs and credit notes → table PeakHistory (S1/S4): the history the deal type rule reads (lib/dealtype.js).
// Kept in the database only (hub.DB_ONLY): never copied to the shared Google Sheet.
// Reads PEAK only: the lists of the range, then each new or changed document (the list has no status, pre-VAT or QT
// number), then the contacts whose tax ID is not known. Writes only the app's own tables. One pull is all or nothing: a
// document or a contact PEAK did not answer in full stops it, stores nothing, and its days do not count as pulled.
// One pull covers at most 31 days, READ_MAX documents and RUN_MAX requests (the Vercel time limit, and PEAK's 120 reads a
// minute), so a backfill from 01/07/2024 is run month by month. All pulls of a calendar month together stop at monthMax().
const hub = require('./hub');
const peak = require('./peak');

const HISTORY_FROM = '2024-07-01';
const READ_MAX = 100; // documents read one by one in one pull
const RUN_MAX = 120; // requests one pull may send, whatever it is asked for
const RUN_MS = 35e3; // no request leaves later than this: time is left to store and to write the count (api/users.js has 60 s)
const LEASE_MS = 75e3; // a pull that has not ended by then is dead (its function was cut)
// Requests all pulls of one calendar month may send: PEAK's 1,000 free ones + 500 baht at 0.50 each (agreed 23/12/2026).
// PEAK_HISTORY_MONTH_MAX changes it. Other PEAK use of the same account is not known here, so it is not taken off.
const monthMax = () => (/^\d+$/.test(process.env.PEAK_HISTORY_MONTH_MAX || '') ? Number(process.env.PEAK_HISTORY_MONTH_MAX) : 2000);
const num = (x) => { const n = Number(String(x ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const up = (s) => String(s || '').trim().toUpperCase();
const digits = (s) => String(s || '').replace(/\D/g, '');
const dmyOf = (ymd) => { const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(ymd || '')); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
const isVoid = (d) => Number(d.isVoid) === 1 || /void/i.test(d.status || '');
const statusOf = (d) => (isVoid(d) ? 'Voided' : String(d.status || '').trim());
const bad = (m) => Object.assign(new Error(m), { status: 400 });

// Pre-VAT of a PEAK document: preTaxAmount, else net − VAT.
const preOf = (d) => r2(d.preTaxAmount !== undefined && d.preTaxAmount !== null && d.preTaxAmount !== '' ? num(d.preTaxAmount) : num(d.netAmount) - num(d.vatAmount));
const given = (x) => x !== undefined && x !== null && /\d/.test(String(x));
// What a document that counts must say for itself, or '' when it is all there: its date and its pre-VAT. An amount that
// is missing is not 0, and the net alone is not the pre-VAT.
function lacks(d) {
  if (!dmyOf(d.issuedDate)) return 'วันที่';
  if (!approved(statusOf(d))) return '';
  return (given(d.preTaxAmount) || (given(d.netAmount) && given(d.vatAmount))) && !(preOf(d) === 0 && num(d.netAmount) > 0) ? '' : 'ยอดก่อน VAT';
}
function complete(d) {
  const what = lacks(d);
  if (what) throw Object.assign(new Error(`PEAK ส่ง ${d.code || d.id} มาไม่ครบ (ไม่มี${what}) ยังไม่ได้บันทึกอะไร`), { status: 502 });
}
// Tag text of a PEAK document (tags as strings or { name }); the CRM opportunity ID is looked for in it and the remark.
function tagOf(d) {
  const t = d.tags || d.tag || d.tagList || [];
  return (Array.isArray(t) ? t : [t]).map((x) => (x && typeof x === 'object' ? x.name || x.tagName || x.code || '' : x)).filter(Boolean).join(', ').slice(0, 300);
}
const taxOfDoc = (d) => digits(d.taxNumber || d.contactTaxNumber || d.taxId || (d.contact && d.contact.taxNumber));
// Only a company's tax ID (13 digits starting with 0) is kept: a person's ID card number is not copied out of PEAK
// (HR Desk / PDPA). Those documents keep their PEAK contact code, which the deal type rule then uses as the customer.
const company = (t) => (t.length === 13 && t[0] === '0' ? t : '');

function rowOf(kind, d, { tax, from, at, listKey = '' }) {
  const dealtype = require('./dealtype');
  const tag = tagOf(d);
  const kept = company(tax);
  const base = { kind, issueDate: dmyOf(d.issuedDate), taxId: kept, contactCode: up(d.contactCode), preVat: preOf(d), status: statusOf(d),
    tag, opportunityId: dealtype.oppOf([tag, d.remark || '', d.reference || '']), taxIdFrom: kept ? from : tax === 'personal' || tax.length === 13 ? 'personal' : 'none', syncedAt: at, listKey };
  if (kind === 'INV') return { ...base, peakIvId: d.id, ivNo: up(d.code), qtNo: up(d.referenceCode || ''), peakCnId: '', cnNo: '' };
  // The INV a credit note credits: by id when PEAK gives it, else its number.
  return { ...base, peakCnId: d.id, cnNo: up(d.code), peakIvId: d.invoiceId || d.transactionId || d.referenceId || '', ivNo: up(d.invoiceCode || d.transactionCode || d.referenceCode || d.reference || ''), qtNo: '' };
}

const ymd = (s) => String(s || '').replace(/-/g, '');
function checkRange(from, to) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw bad('ช่วงวันที่ไม่ถูกต้อง (YYYY-MM-DD ถึง YYYY-MM-DD)');
  if (from < HISTORY_FROM) throw bad(`เริ่มได้ตั้งแต่ ${HISTORY_FROM}`);
  if ((Date.parse(to) - Date.parse(from)) / 86400e3 > 30) throw bad('ครั้งละไม่เกิน 31 วัน (ดึงทีละเดือน)');
}

// PEAK requests spent on pulls and dry runs, per calendar month they were sent in (the quota is monthly): { 'yyyy-mm': n }.
// A pull that is running, or died, counts as all it was allowed to send.
function callsByMonth(log) {
  const out = {};
  for (const l of log) {
    const n = l.source === 'peakhistory' && / · PEAK (\d+) calls$/.exec(String(l.detail || '')), d = /^\d{2}\/(\d{2})\/(\d{4})/.exec(String(l.at || ''));
    if (n && d) out[`${d[2]}-${d[1]}`] = (out[`${d[2]}-${d[1]}`] || 0) + Number(n[1]);
  }
  return out;
}

// One pull at a time, and the monthly limit. Both live in SyncLog, which every server instance reads: the pull's line is
// written before PEAK is asked, with the most it may send, and end() rewrites it with what was really sent. Of two pulls
// at the same moment the first line goes on. No line written, or the log not readable = no pull.
async function begin(range, want) {
  const id = `${Date.now()}-${require('crypto').randomUUID().slice(0, 8)}`, at = hub.sheetDateTime();
  await hub.appendRows('SyncLog', [{ at, source: 'peakhistory', event: 'history_running', reference: range, detail: `run ${id} · PEAK ${want} calls` }]);
  const log = await hub.readTable('SyncLog');
  const running = log.filter((l) => l.source === 'peakhistory' && l.event === 'history_running');
  const mine = running.find((l) => String(l.detail).startsWith(`run ${id} `));
  if (!mine) throw new Error('บันทึก SyncLog ไม่ได้ จึงไม่เริ่มดึงจาก PEAK');
  const end = (event, detail, calls) => hub.updateRow('SyncLog', mine._row, { event, detail: `${String(detail).slice(0, 900)} · PEAK ${calls} calls` });
  const refuse = async (message) => { await end('history_pull_refused', message, 0); throw Object.assign(new Error(message), { status: 409 }); };
  if (running.some((l) => l._row < mine._row && Date.now() - Number((/^run (\d+)-/.exec(l.detail) || [])[1]) < LEASE_MS)) await refuse('มีการดึงประวัติ PEAK อีกรอบกำลังทำงานอยู่ รอ 1 นาทีแล้วลองใหม่');
  const max = monthMax(), used = callsByMonth(log.filter((l) => l !== mine))[`${at.slice(6, 10)}-${at.slice(3, 5)}`] || 0;
  if (used >= max) await refuse(`เดือนนี้ดึงประวัติ PEAK ครบเพดาน ${max} ครั้งแล้ว (ใช้ไป ${used}) จึงไม่เรียก PEAK`);
  return { end, used, max };
}

// Pull INVs and credit notes issued from..to (yyyy-mm-dd) and bring PeakHistory in line. dryRun: read PEAK's lists only
// and store nothing: out.toRead says how many documents a real run would read, and up to how many contacts.
// out.peakCalls is the number of requests really sent, in both. Each run, failed ones too, leaves it in SyncLog.
// maxCalls: the most this run may send to PEAK (never above RUN_MAX or what is left of the month). When the lists show it
// needs more, it stops there and stores nothing (truncated: true); retries can never take it past the limit either
// (lib/peak.js meter).
async function pull(from, to, { dryRun = false, maxCalls } = {}) {
  const until = Date.now() + RUN_MS;
  checkRange(from, to);
  if (maxCalls !== undefined && !(Number.isInteger(maxCalls) && maxCalls > 0)) throw bad('maxCalls ต้องเป็นจำนวนเต็มตั้งแต่ 1');
  if (!hub.stores('PeakHistory')) throw Object.assign(new Error('ประวัติ PEAK เก็บในฐานข้อมูลเท่านั้น (HUB_MODE=pg)'), { status: 409 });
  const want = Math.min(maxCalls ?? RUN_MAX, RUN_MAX);
  const { end, used, max } = await begin(`${from}..${to}`, want);
  const cap = Math.min(want, max - used);
  const why = cap < want ? ` (เดือนนี้เหลือ ${cap} จาก ${max})` : cap === RUN_MAX ? ` (PEAK รับ ${RUN_MAX} ครั้งต่อนาที)` : '';
  const { value, error, calls } = await peak.meter(async () => {
    // Read first, and never as "empty" when the read fails: that would add every document a second time. No PEAK call yet.
    const have = await hub.readTable('PeakHistory');
    return pullRange(from, to, have, dryRun, { cap, why });
  }, cap, until);
  if (error) {
    await end('history_pull_failed', `${dryRun ? 'dry run · ' : ''}${String(error.message).slice(0, 200)}`, calls).catch((e) => console.error('SyncLog write failed', e));
    error.message = `${error.message} (ใช้โควตา PEAK ไปแล้ว ${calls} ครั้ง)`;
    throw error;
  }
  const { touched = [], ...out } = value;
  out.peakCalls = calls;
  out.month = { used: used + calls, max };
  out.quotaNote = `เรียก PEAK จริง ${calls} ครั้ง${dryRun && out.toRead ? ` (dry run อ่านแค่รายการ ดึงจริงจะอ่านเอกสารอีก ${out.toRead.documents} ครั้ง และผู้ติดต่อไม่เกิน ${out.toRead.contacts} ครั้ง)` : ''}`;
  const what = `INV ${out.read.inv} · CN ${out.read.cn} · +${out.added} ~${out.updated}`;
  // coverage() counts only history_pull as days fully pulled: a truncated or dry run must never carry that name.
  let unlogged = null;
  await end(out.truncated ? 'history_pull_truncated' : dryRun ? 'history_dryrun' : 'history_pull', what, calls).catch((e) => { unlogged = e; });
  // Rows already computed follow the new history (a void, a credit note, an older INV now known).
  // They are named by their row in the book when there is one: it knows the QT that PEAK's document may lack.
  if (!dryRun && (out.added || out.updated)) {
    const book = await hub.readTable('Invoices').catch(() => []);
    const row = (h) => book.find((r) => r.peakIvId && r.peakIvId === h.peakIvId) || book.find((r) => !r.peakIvId && up(r.ivNo) === up(h.ivNo)) || h;
    out.dealType = await require('./dealtype').after('history_pull', [], touched.map(row));
  }
  // Without its line the days do not count as pulled: never answered as a success. Pulled again, nothing is read twice.
  if (unlogged) throw Object.assign(new Error(`ดึงแล้ว แต่บันทึกผลลง SyncLog ไม่ได้ วันช่วงนี้จึงยังไม่นับว่าดึงครบ ดึงซ้ำอีกครั้ง (ใช้โควตา PEAK ไปแล้ว ${calls} ครั้ง): ${unlogged.message}`), { status: 502 });
  return out;
}

// Run PEAK reads side by side. When one fails, the others are told to stop (no further page, document or retry) and all
// are waited for before the error goes up: nothing is sent after the calls are counted, and no quota goes to a lost pull.
async function together(jobs) {
  const stop = new AbortController();
  let failure = null;
  const out = await Promise.all(jobs.map((job) => job({ signal: stop.signal }).catch((e) => { failure = failure || e; stop.abort(); })));
  if (failure) throw failure;
  return out;
}
const KINDS = [
  { kind: 'INV', id: (h) => h.peakIvId, no: (h) => h.ivNo, list: (...a) => peak.listInvoices(...a), read: (...a) => peak.readInvoices(...a) },
  { kind: 'CN', id: (h) => h.peakCnId, no: (h) => h.cnNo, list: (...a) => peak.listCreditNotes(...a), read: (...a) => peak.readCreditNotes(...a) },
];
const approved = (s) => !!String(s || '').trim() && !/void|cancel|draft|await/i.test(String(s));
const listKeyOf = (x) => [peak.linkNo(x.documentLink), ymd(x.issuedDate).slice(0, 8), num(x.netAmount), up(x.contactCode)].join('|');
const keyNo = (h) => String(h.listKey || '').split('|')[0];
// A stored row with no date, or with no pre-VAT on a document PEAK lists with an amount, is read again.
const storedWhole = (h) => !!h.issueDate && (num(h.preVat) !== 0 || num(String(h.listKey || '').split('|')[2]) === 0);

const STATUS_LISTS = [[1, 'Draft'], [2, 'Awaiting approval'], [8, 'Voided']]; // the extra lists read when PEAK leaves a status out

async function pullRange(from, to, have, dryRun, { cap, why }) {
  const at = hub.sheetDateTime();
  const range = [ymd(from), ymd(to)];
  const lists = await together(KINDS.map((k) => (o) => k.list(...range, o)));
  const base = { from, to, read: { inv: lists[0].docs.length, cn: lists[1].docs.length }, truncated: false, added: 0, updated: 0, contactReads: 0, noTaxId: [], months: [], dryRun: !!dryRun };
  // A list cut at the page cap is not the whole range: store nothing (half a month would give wrong deal types) and
  // read no document. The caller pulls shorter ranges instead.
  if (lists.some((l) => l.truncated)) return { ...base, truncated: true, message: `ข้อมูลเกิน ${peak.LIST_MAX_PAGES} หน้าของ PEAK ยังไม่ได้บันทึกอะไร แบ่งช่วงวันที่ให้สั้นลงแล้วดึงใหม่` };
  // What has to be read by itself: listed documents not stored yet, changed since, or not approved (or not whole)
  // when last read; and stored approved documents of the range PEAK no longer lists (voided or deleted since, or moved to another date).
  const inRange = (h) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(h.issueDate || '')); return !!m && m[3] + m[2] + m[1] >= range[0] && m[3] + m[2] + m[1] <= range[1]; };
  const plan = KINDS.map((k, i) => {
    const mine = have.filter((h) => h.kind === k.kind && k.id(h));
    const same = new Set(mine.filter((h) => approved(h.status) && storedWhole(h)).map((h) => h.listKey).filter(Boolean));
    const listed = new Map(lists[i].docs.map((x) => [peak.linkNo(x.documentLink), x]));
    const fresh = [...listed.values()].filter((x) => !same.has(listKeyOf(x)));
    // A row without the link number (stored before it was kept) is matched by its number and date.
    const byNo = new Set(lists[i].docs.map((x) => `${up(x.code)}|${dmyOf(x.issuedDate)}`));
    const gone = new Map(mine.filter((h) => approved(h.status) && inRange(h) && !(keyNo(h) ? listed.has(keyNo(h)) : byNo.has(`${up(k.no(h))}|${h.issueDate}`))).map((h) => [k.id(h), h]));
    return { ...k, listed, fresh, gone, codes: [...new Set(fresh.map((x) => x.code))], stored: new Set(mine.map(keyNo).filter(Boolean)) };
  });
  // Tax ID by PEAK contact code: from rows already pulled, else one contact read per code (S1: missing → the contact's).
  // A contact already read (with or without a tax ID, or a person's) is not read again: each read is one PEAK call.
  const taxByCode = new Map();
  for (const h of have) if (h.contactCode && (h.taxIdFrom === 'contact' || ((h.taxIdFrom === 'none' || h.taxIdFrom === 'personal') && !h.taxId))) {
    if (!taxByCode.has(up(h.contactCode)) || h.taxId) taxByCode.set(up(h.contactCode), h.taxIdFrom === 'personal' ? 'personal' : digits(h.taxId));
  }
  const unknown = (docs) => [...new Set(docs.filter((d) => taxOfDoc(d).length !== 13 && d.contactCode && !taxByCode.has(up(d.contactCode))).map((d) => up(d.contactCode)))];
  const codes = unknown(plan.flatMap((k) => k.fresh));
  const toRead = { documents: plan.reduce((t, k) => t + k.codes.length + k.gone.size, 0), contacts: codes.length };
  if (dryRun) toRead.contactCodes = codes; // the same customer is in many months: a count over several ranges must take it once
  // Every read still to come at its highest: the contacts are an upper bound, and credit notes may need the status lists.
  const worst = peak.spent() + toRead.documents + toRead.contacts + (plan[1].codes.length + plan[1].gone.size ? STATUS_LISTS.length : 0);
  const tooMuch = toRead.documents > READ_MAX ? `ต้องอ่านเอกสาร ${toRead.documents} ใบ เกิน ${READ_MAX} ใบต่อครั้ง`
    : worst > (dryRun ? RUN_MAX : cap) ? `รอบนี้อาจเรียก PEAK ถึง ${worst} ครั้ง เกินเพดาน ${dryRun ? RUN_MAX : cap} ครั้ง${dryRun ? '' : why}` : '';
  if (tooMuch) return { ...base, toRead, truncated: true, message: `${tooMuch} ยังไม่ได้บันทึกอะไร แบ่งช่วงวันที่ให้สั้นลงแล้วดึงใหม่` };
  if (dryRun) {
    const isNew = plan.reduce((t, k) => t + k.fresh.filter((x) => !k.stored.has(peak.linkNo(x.documentLink))).length, 0);
    return { ...base, toRead, added: isNew, updated: plan.reduce((t, k) => t + k.fresh.length + k.gone.size, 0) - isNew };
  }
  const docs = await readAll(plan, range);
  const need = unknown(docs.flat());
  // A contact PEAK does not answer stops the pull: without its tax ID, two codes of one company read as two customers.
  const contacts = await together(need.map((code) => (o) => peak.getContactByCode(code, { ...o, strict: true }).catch((e) => { e.message = `อ่านผู้ติดต่อ ${code} ไม่ได้: ${e.message}`; throw e; })));
  need.forEach((code, i) => { const t = digits(contacts[i] && contacts[i].taxNumber); taxByCode.set(code, t.length === 13 && !company(t) ? 'personal' : t); });
  const rows = [];
  for (const [i, { kind }] of KINDS.entries()) {
    for (const d of docs[i]) {
      const own = taxOfDoc(d);
      const viaContact = taxByCode.get(up(d.contactCode)) || '';
      const tax = own.length === 13 ? own : viaContact;
      rows.push(rowOf(kind, d, { tax, from: own.length === 13 ? 'doc' : 'contact', at, listKey: d.listKey }));
    }
  }
  const key = (r) => `${r.kind}|${r.kind === 'INV' ? r.peakIvId : r.peakCnId}`;
  // Two pulls at once can leave a document twice: every copy is kept in line, so a void never misses one.
  const byKey = new Map();
  for (const h of have) byKey.set(key(h), [...(byKey.get(key(h)) || []), h]);
  const add = [], news = [];
  let updated = 0;
  const cmp = ['peakIvId', 'ivNo', 'issueDate', 'taxId', 'contactCode', 'preVat', 'status', 'qtNo', 'tag', 'opportunityId', 'cnNo', 'taxIdFrom', 'listKey'];
  for (const r of rows) {
    const olds = byKey.get(key(r));
    if (!olds) { add.push(r); news.push(r); byKey.set(key(r), [r]); continue; }
    let moved = false;
    for (const old of olds) if (cmp.some((k) => String(old[k] ?? '') !== String(r[k] ?? ''))) { await hub.updateRow('PeakHistory', old._row, r); Object.assign(old, r); moved = true; }
    if (moved) { updated++; news.push(r); }
  }
  if (add.length) await hub.appendRows('PeakHistory', add);
  // The INVs whose history is new or changed, for the deal type step to name: a credit note stands for the INV it credits.
  const invs = [...byKey.values()].map((x) => x[0]).filter((h) => h.kind === 'INV');
  const touched = news.map((r) => (r.kind === 'INV' ? r : (r.peakIvId && invs.find((h) => h.peakIvId === r.peakIvId)) || (r.ivNo && invs.find((h) => up(h.ivNo) === r.ivNo)) || { ...r, ivNo: r.ivNo || r.cnNo }));
  return { ...base, toRead, touched, added: add.length, updated, contactReads: need.length,
    noTaxId: rows.filter((r) => r.kind === 'INV' && !r.taxId).map((r) => r.ivNo), months: summary([...byKey.values()].map((x) => x[0]), from, to) };
}

// The documents of the plan in full, per kind. Every listed document must come back, with an id, a status, a date and a
// pre-VAT, or the pull stops: a gap would read as "no earlier INV", or as an INV of 0 baht. A voided INV reads "Draft" in PEAK, so it never counts.
async function readAll(plan, range) {
  const reads = await together(plan.flatMap((k, i) => [
    ...k.codes.map((code) => async (o) => [i, null, await k.read({ code }, o)]),
    ...[...k.gone].map(([id, h]) => async (o) => [i, h, await k.read({ id }, o)]),
  ]));
  const out = plan.map(() => new Map());
  for (const [i, gone, got] of reads) {
    const k = plan[i];
    if (gone) {
      const d = got.find((x) => x.id === k.id(gone)) || {};
      const day = ymd(d.issuedDate).slice(0, 8);
      const old = { id: k.id(gone), code: k.no(gone), issuedDate: gone.issueDate.split('/').reverse().join(''), contactCode: gone.contactCode, preTaxAmount: gone.preVat, referenceCode: gone.qtNo, tags: gone.tag, invoiceId: gone.peakIvId, invoiceCode: gone.ivNo };
      // Still dated in the range but not listed any more: PEAK leaves voided documents out. What it leaves blank stays as stored.
      const now = { ...old, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v !== null && v !== undefined && v !== '')), status: statusOf(d) || (day && (day < range[0] || day > range[1]) ? gone.status : 'Voided'), listKey: d.documentLink ? listKeyOf(d) : gone.listKey };
      if (d.id && approved(now.status)) complete({ ...d, code: now.code, status: now.status });
      out[i].set(k.id(gone), now);
      continue;
    }
    for (const d of got) { const x = k.listed.get(peak.linkNo(d.documentLink)); if (x && d.id) out[i].set(d.id, { ...d, contactCode: d.contactCode || x.contactCode, listKey: listKeyOf(x) }); }
  }
  for (const [i, k] of plan.entries()) {
    const seen = new Set([...out[i].values()].map(keyNo));
    const lost = k.fresh.find((x) => !seen.has(peak.linkNo(x.documentLink)));
    if (lost) throw Object.assign(new Error(`PEAK ไม่ส่งรายละเอียดของ ${lost.code} มา ยังไม่ได้บันทึกอะไร`), { status: 502 });
    // PEAK's credit note may come without a status: then its own lists of drafts, awaiting and voided ones say it.
    const blank = [...out[i].values()].filter((d) => !statusOf(d));
    if (blank.length) {
      const off = new Map();
      const lists = await together(STATUS_LISTS.map(([status]) => (o) => k.list(...range, { ...o, status })));
      if (lists.some((l) => l.truncated)) throw Object.assign(new Error('อ่านสถานะจาก PEAK ได้ไม่ครบ แบ่งช่วงวันที่ให้สั้นลงแล้วดึงใหม่'), { status: 502 });
      lists.forEach((l, n) => l.docs.forEach((x) => off.set(peak.linkNo(x.documentLink), STATUS_LISTS[n][1])));
      for (const d of blank) d.status = off.get(keyNo(d)) || 'Approve';
    }
    for (const [id, d] of out[i]) if (!k.gone.has(id)) complete(d); // the gone ones were checked as PEAK sent them
  }
  return out.map((m) => [...m.values()]);
}

// Per month: count and pre-VAT of approved INVs and credit notes (S1 acceptance: equal to PEAK's own list).
function summary(history, from = HISTORY_FROM, to = '9999-12-31') {
  const dealtype = require('./dealtype');
  const lo = dealtype.dayMs(from), hi = dealtype.dayMs(to);
  const m = new Map();
  for (const h of history) {
    const ms = dealtype.dayMs(h.issueDate);
    if (ms === null || ms < lo || ms > hi) continue;
    const k = h.issueDate.slice(6, 10) + '-' + h.issueDate.slice(3, 5);
    if (!m.has(k)) m.set(k, { month: k, inv: 0, invPreVat: 0, cn: 0, cnPreVat: 0, voidOrDraft: 0 });
    const x = m.get(k);
    if (!approved(h.status)) { x.voidOrDraft++; continue; }
    if (h.kind === 'INV') { x.inv++; x.invPreVat = r2(x.invPreVat + num(h.preVat)); } else { x.cn++; x.cnPreVat = r2(x.cnPreVat + num(h.preVat)); }
  }
  return [...m.values()].sort((a, b) => (a.month < b.month ? -1 : 1));
}

// S1 acceptance check on what is stored: months covered, and the B2B tax IDs of H2 rows without 2 years of history.
async function coverage({ from = '2026-07-01', to = '2026-12-31' } = {}) {
  const dealtype = require('./dealtype');
  const [history, invoices, log] = await Promise.all([hub.readTable('PeakHistory'), hub.readTable('Invoices'), hub.readTable('SyncLog').catch(() => [])]);
  const months = summary(history);
  // Days covered by complete pulls. Having some documents is not enough: a month pulled by half, or cut at the page
  // cap, must still show as missing (a long month is pulled in shorter ranges, so whole months are not asked for).
  const have = new Set(), pulled = new Set(); // days, and the ranges as they were pulled: what a stopped full pull goes on from
  for (const l of log) {
    const m = l.event === 'history_pull' && /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(String(l.reference || ''));
    if (!m) continue;
    pulled.add(m[0]);
    for (let t = Date.parse(m[1]); t <= Date.parse(m[2]); t += 86400e3) have.add(t);
  }
  const lo = dealtype.dayMs(from), hi = dealtype.dayMs(to);
  const gaps = [];
  for (const r of invoices) {
    const ms = dealtype.dayMs(r.issueDate);
    if (!r.ivNo || !dealtype.applies(r.segment) || ms === null || ms < lo || ms > hi) continue;
    // From two years back (its whole month) to the INV's own day: every day must be in a complete pull.
    const t = new Date(dealtype.twoYearsBefore(ms));
    const start = Math.max(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1), Date.UTC(2024, 6, 1));
    const miss = [];
    for (let d = new Date(start); d.getTime() <= ms; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
      const k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      const last = Math.min(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0), ms);
      for (let t = d.getTime(); t <= last; t += 86400e3) if (!have.has(t)) { miss.push(k); break; }
    }
    if (miss.length) gaps.push({ ivNo: r.ivNo, missingMonths: miss.length, first: miss[0], last: miss[miss.length - 1] });
  }
  // R1: Invoices rows of the range (every segment and source) with no 13-digit tax ID; each carries taxIdMissing and
  // keys on its PEAK contact code. withoutFlag is the acceptance count (always 0: the flag is read from the row).
  const blank = invoices.filter((r) => { const ms = dealtype.dayMs(r.issueDate); return r.ivNo && ms !== null && ms >= lo && ms <= hi && !/^\d{13}$/.test(String(r.taxId || '').replace(/[\s-]/g, '')); });
  const taxIdMissing = { rows: blank.length, withoutFlag: blank.filter((r) => !dealtype.taxIdMissing(r)).length, withoutContactCode: blank.filter((r) => !String(r.clientCode || '').trim()).length,
    ivNos: blank.slice(0, 50).map((r) => r.ivNo) };
  return { rows: history.length, months, pulled: [...pulled].sort(), peakCalls: callsByMonth(log), peakMonthMax: monthMax(), h2RowsWithoutFullHistory: gaps.length, gaps: gaps.slice(0, 50), taxIdMissing };
}

module.exports = { HISTORY_FROM, READ_MAX, RUN_MAX, pull, summary, coverage, rowOf, _test: { tagOf, preOf, statusOf } };
