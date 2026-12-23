// PEAK Open API: quotations as Draft, for accounting to review and approve in PEAK.
//
// PEAK_MODE  off (default) | uat | prod
//   off  → nothing is sent; the request stays "new" in the Revenue Hub.
//   uat  → https://peakengineapidev.azurewebsites.net/api/v1
//   prod → https://api.peakaccount.com/api/v1
//
// Credentials (Vercel env only): PEAK_CONNECT_ID, PEAK_PASSWORD (both sent by PEAK for the
// app "Globish Sales Desk"), PEAK_USER_TOKEN (made in PEAK → ตั้งค่า → เชื่อมต่อแอปพลิเคชันภายนอก
// with the Application Code, while signed in as the PEAK user whose rights the app should have).
//
// Signing (PEAK client-token guide, checked 11 Nov 2026):
//   Time-Stamp     = yyyyMMddHHmmss, UTC+0 only
//   Time-Signature = HMAC-SHA1(Time-Stamp, key = connectId)
//   ClientToken body = { PeakClientToken: { connectId, password } } → { PeakClientToken: { token, resCode } }, valid 24 h
// The guide still doesn't say hex or base64. Default hex (PEAK's Postman collection uses
// CryptoJS); set PEAK_SIG_ENCODING=base64 if UAT answers "Invalid TimeSignature".
//
// Limits (PEAK "API Rate Limiting & Concurrency Control"):
//   ClientToken 10/min per IP; per User Token 20 concurrent GET, 10 concurrent POST.
//   429 body: { error: "RATE_LIMITED", type, policy, retryAfterSeconds }. Wait, don't hammer.
// Data limits per request: 10 documents, 100 lines per document, 10 tags per document.
//
// Safety: this module only creates documents as Draft. PEAK approves a document when status is
// omitted (createbyquotation says so explicitly), so every create sets status 'Draft' and
// refuses anything else. There is no approve call here on purpose. The one void call (voidInvoice) is used only
// by accounting's data-check card on the sales page, on an approved INV with no payment.

const crypto = require('crypto');

const BASE = {
  uat: 'https://peakengineapidev.azurewebsites.net/api/v1',
  prod: 'https://api.peakaccount.com/api/v1',
};

let forced = null; // set only by testConnection (read-only check while PEAK_MODE is still off)
function mode() {
  if (forced) return forced;
  const m = String(process.env.PEAK_MODE || 'off').toLowerCase();
  return BASE[m] ? m : 'off';
}

function stamp(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function signature(ts, connectId, enc = process.env.PEAK_SIG_ENCODING) {
  return crypto.createHmac('sha1', connectId).update(ts).digest(String(enc || '').toLowerCase() === 'base64' ? 'base64' : 'hex');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-instance concurrency gate under PEAK's per-User-Token caps (GET 20, POST 10).
function gate(max) {
  let running = 0; const queue = [];
  const next = () => { if (running < max && queue.length) { running++; queue.shift()(); } };
  return async (fn) => {
    await new Promise((r) => { queue.push(r); next(); });
    try { return await fn(); } finally { running--; next(); }
  };
}
const gates = { GET: gate(10), POST: gate(5) };

let clientToken = null; // { token, exp } cached per instance (valid 24 h; endpoint allows 10/min per IP)

function fail(msg, extra = {}) { return Object.assign(new Error(msg), { status: 502 }, extra); }

// PEAK often answers HTTP 200 with an error inside: { PeakX: { resCode: "4xx", resDesc } }.
function resCodeOf(data) {
  if (!data || typeof data !== 'object') return null;
  const inner = Object.values(data).find((v) => v && typeof v === 'object' && 'resCode' in v);
  return inner ? { code: String(inner.resCode), desc: inner.resDesc || '' } : null;
}

// Every HTTP request really sent to PEAK inside fn (retries and the Client-Token request too): the number to hold
// against the monthly quota, so it never reads lower than what was spent. meter(fn, max, until) → { value | error, calls }.
// max: a hard limit, retries included. Once that many are sent, the next one is refused before it leaves (overBudget).
// until: the moment (ms) after which nothing more leaves, so the caller can still answer within its own time limit.
// spent() = the count so far, inside fn. Inside a meter a read that PEAK fails once (5xx, or the line drops) is sent once
// more, and a "too many requests" with a long wait fails at once: asking again before the wait is over only costs calls.
const meterAls = new (require('async_hooks').AsyncLocalStorage)();
const spent = () => (meterAls.getStore() || { calls: 0 }).calls;
async function meter(fn, max = Infinity, until = Infinity) {
  const m = { calls: 0, max, until };
  return meterAls.run(m, async () => {
    try { return { value: await fn(), calls: m.calls }; } catch (error) { return { error, calls: m.calls }; }
  });
}

// signal (an AbortSignal, optional): once aborted, nothing more is sent for this call: no first try, no retry. A request
// already on its way is let finish, so meter() counts exactly what PEAK received.
const overBudget = (max) => Object.assign(new Error(`ครบเพดานเรียก PEAK ${max} ครั้งของรอบนี้แล้ว จึงหยุดส่งคำขอ`), { status: 409, overBudget: true });
const outOfTime = () => Object.assign(new Error('PEAK ตอบช้า รอบนี้ใช้เวลาเกินที่ให้ จึงหยุดส่งคำขอ'), { status: 504, slow: true });
const stopped = () => Object.assign(new Error('หยุดดึงจาก PEAK แล้ว'), { status: 409, stopped: true });

async function request(method, path, { body, query, withClientToken = true, retries = 3, signal } = {}) {
  const m = mode();
  if (m === 'off') throw Object.assign(new Error('PEAK_MODE = off'), { status: 503 });
  const connectId = process.env.PEAK_CONNECT_ID;
  if (!connectId) throw Object.assign(new Error('Server ยังไม่ได้ตั้งค่า PEAK_CONNECT_ID'), { status: 500 });
  if (withClientToken && !process.env.PEAK_USER_TOKEN) throw Object.assign(new Error('Server ยังไม่ได้ตั้งค่า PEAK_USER_TOKEN'), { status: 500 });
  const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== '')).toString() : '';
  let tokenRefreshes = 0, again = false;
  const began = Date.now();
  for (let attempt = 0; ; attempt++) {
    if (signal && signal.aborted) throw stopped();
    const ts = stamp();
    const headers = { 'Content-Type': 'application/json', 'Time-Stamp': ts, 'Time-Signature': signature(ts, connectId) };
    let sentToken = null;
    if (withClientToken) {
      sentToken = await getClientToken();
      headers['Client-Token'] = sentToken;
      headers['User-Token'] = process.env.PEAK_USER_TOKEN;
    }
    // PEAK sometimes takes very long to answer. Stop waiting after 12 s so the page gets a clear message
    // instead of the whole request dying at Vercel's 30 s limit (and a stuck call holding up the queue).
    const counter = meterAls.getStore();
    const send = () => {
      if (signal && signal.aborted) throw stopped();
      if (counter && counter.calls >= counter.max) throw overBudget(counter.max);
      if (counter && Date.now() > counter.until) throw outOfTime();
      if (counter) counter.calls++;
      return fetch(BASE[m] + path + qs, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12000) });
    };
    const once = counter && method === 'GET' && !again;
    let res;
    try { res = await (gates[method] || gates.POST)(send); } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw fail('PEAK ตอบช้าเกินไป (เกิน 12 วินาที) ลองใหม่อีกครั้ง', { slow: true });
      if (once && e && !e.status) { again = true; await sleep(300); continue; } // never reached PEAK, or its answer was lost
      if (counter && e && !e.status) throw fail('ติดต่อ PEAK ไม่ได้ (สายหลุด) ลองใหม่อีกครั้ง');
      throw e;
    }
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (once && res.status >= 500) { again = true; await sleep(300); continue; }

    if (res.status === 429) {
      if (attempt >= retries) throw fail(`PEAK 429 ${data.policy || ''}: ส่งคำขอถี่เกินไป`, { rateLimited: true });
      const header = Number(res.headers.get && res.headers.get('retry-after'));
      const wait = (Number.isFinite(header) && header > 0 ? header : Number(data.retryAfterSeconds) || 2 ** attempt) * 1000;
      if (counter && wait > 8000) throw fail(`PEAK แจ้งว่าส่งคำขอถี่เกินไป รอ ${Math.ceil(wait / 1000)} วินาทีแล้วลองใหม่`, { rateLimited: true });
      if (Date.now() - began + Math.min(wait, 8000) > 18000) throw fail('PEAK แจ้งว่าส่งคำขอถี่เกินไป รอสักครู่แล้วลองใหม่', { rateLimited: true });
      await sleep(Math.min(wait, 8000));
      continue;
    }
    // An expired or rejected Client-Token: drop the cache and try once more.
    // PEAK keeps only the newest Client-Token: a token issued to another server instance (or to a request
    // running at the same moment) makes ours invalid. Get a new one and try again, a few times, with a short
    // random wait so two requests don't keep cancelling each other's token.
    if (withClientToken && tokenRefreshes < 3 && (res.status === 401 || /client[- ]?token/i.test(text) && /invalid|expire|unauthor/i.test(text))) {
      if (clientToken && clientToken.token === sentToken) clientToken = null; // someone else may already have a newer one
      tokenRefreshes++;
      await sleep(150 * tokenRefreshes + Math.floor(Math.random() * 250));
      continue;
    }
    if (!res.ok) throw fail(`PEAK ${res.status}: ${text.slice(0, 300)}`);
    const rc = resCodeOf(data);
    if (rc && rc.code !== '200') throw fail(`PEAK ${rc.code}: ${rc.desc}`.slice(0, 300), { resCode: rc.code });
    return data;
  }
}

const call = (path, body, opts = {}) => request('POST', path, { ...opts, body });
const get = (path, query, opts = {}) => request('GET', path, { ...opts, query });

let tokenFetch = null; // one token request at a time per instance: callers at the same moment share it
async function getClientToken() {
  if (clientToken && Date.now() < clientToken.exp) return clientToken.token;
  if (!process.env.PEAK_PASSWORD) throw Object.assign(new Error('Server ยังไม่ได้ตั้งค่า PEAK_PASSWORD'), { status: 500 });
  if (!tokenFetch) {
    tokenFetch = (async () => {
      const data = await call('/ClientToken', {
        PeakClientToken: { connectId: process.env.PEAK_CONNECT_ID, password: process.env.PEAK_PASSWORD },
      }, { withClientToken: false, retries: 1 });
      const t = data && data.PeakClientToken;
      if (!t || !t.token) throw fail('PEAK ไม่ออก Client Token');
      clientToken = { token: t.token, exp: Date.now() + 23 * 3600e3 };
      return t.token;
    })().finally(() => { tokenFetch = null; });
  }
  return tokenFetch;
}

const ymd = (s) => {
  // accepts yyyy-mm-dd
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  return m ? `${m[1]}${m[2]}${m[3]}` : null;
};

// PEAK applies a product line's `discount` to EACH unit (tested 2026-11-10: qty 2,
// discount 1590 → 3180 off). Our lines store the discount for the whole line, so divide.
function unitDiscount(l) {
  const d = Number(l.discount) || 0;
  const q = Number(l.qty) || 0;
  if (!d || !q) return undefined;
  return String(Math.round((d / q) * 100) / 100);
}

// lines: [{ role, keyHS, component, description, qty, unitPrice }]
// serviceCode(line) → PEAK product/service code or '' (unmapped).
// Withholding tax per line = rate × line amount after discount (PEAK takes an amount, as text).
// WHT is on the amount before VAT: with VAT-inclusive prices, take VAT out first.
function whtOf(l, rate, incl = false) {
  const r = Number(rate) || 0;
  if (!r) return undefined;
  const gross = (Number(l.qty) || 0) * (Number(l.unitPrice) || 0) - (Number(l.discount) || 0);
  const net = incl ? gross / 1.07 : gross;
  return net > 0 ? String(Math.round(net * r) / 100) : '0';
}

// request.vatMode 'incl' → line prices include VAT (B2C / B2E / MaoMao / Others): taxStatus 1.
function buildQuotation(request, lines, serviceCode, today = new Date()) {
  const missing = [];
  const incl = request.vatMode === 'incl';
  const products = lines.map((l) => {
    const code = serviceCode(l);
    if (!code) missing.push(l.role === 'supplement' ? `ส่วนเสริม "${l.component}"` : l.role === 'surcharge' ? `surcharge` : `แพ็กเกจ ${l.packageId}`);
    return { productCode: code || undefined, description: l.description, quantity: l.qty, price: l.unitPrice, discount: unitDiscount(l), vatType: 3, withHoldingTaxAmount: whtOf(l, request.whtRate, incl) };
  });
  // A per-unit discount that doesn't divide evenly leaves satang (1000 / 3 → 999.99).
  // Then move every line discount into PEAK's document-level discountTotal (exact; all lines are VAT 7%).
  const uneven = lines.some((l, i) => {
    const d = Number(l.discount) || 0;
    return d && Math.abs(Number(products[i].discount) * Number(l.qty) - d) > 0.001;
  });
  let discountTotal;
  if (uneven) {
    discountTotal = String(Math.round(lines.reduce((s, l) => s + (Number(l.discount) || 0), 0) * 100) / 100);
    products.forEach((x) => { delete x.discount; });
  }
  const issuedDate = ymd(request.wantedQtDate) || stamp(today).slice(0, 8);
  return {
    missing: [...new Set(missing)],
    body: {
      PeakQuotations: {
        quotations: [{
          issuedDate,
          dueDate: addDays(issuedDate, 30), // PEAK rejects a QT without dueDate (QT validity)
          contactCode: request.clientCode || undefined,
          reference: request.requestId,
          // No remark: PEAK prints it on the customer's document. The note Sales writes to accounting stays in
          // the app (it used to be copied here, with the company, Tax ID and Opportunity ID, and reached the
          // customer); the Opportunity ID is a tag. Accounting types a remark in the Draft when the QT needs one.
          tags: [...require('./crm').oppList(request.opportunityId), request.requestId].filter(Boolean),
          taxStatus: incl ? 1 : 0, // 0 = prices exclude VAT, 1 = include VAT
          discountTotal,
          status: 'Draft',
          products,
        }],
      },
    },
  };
}

// A document inside a 200 response can still carry its own error code.
function docOk(d) {
  if (!d) throw fail('PEAK ไม่ส่งเอกสารที่สร้างกลับมา');
  if (d.resCode && String(d.resCode) !== '200') throw fail(`PEAK ${d.resCode}: ${d.resDesc || ''}`.slice(0, 300), { resCode: String(d.resCode) });
}

function assertDraft(docs) {
  for (const d of [].concat(docs || [])) {
    if (!d || d.status !== 'Draft') throw Object.assign(new Error('PEAK: สร้างได้เฉพาะเอกสารสถานะ Draft'), { status: 500 });
  }
}

async function createQuotationDraft(body) {
  assertDraft(body && body.PeakQuotations && body.PeakQuotations.quotations);
  const data = await call('/Quotations', body, { query: { getResult: 1 }, retries: 2 }); // a 429 is rejected before processing, so a retry can't duplicate
  const q = data && data.PeakQuotations && (data.PeakQuotations.quotations || [])[0];
  docOk(q);
  return { id: q && q.id, code: q && q.code, raw: data };
}

// Contacts by tax ID + branch (PEAK GET /Contacts?taxId=&branchCode=). Read-only.
// PEAK stores some tax IDs with dashes (133 in the 10 Nov export); those won't match a plain
// 13-digit search, so a miss here is "not found in PEAK by this exact tax ID", not proof of absence.
async function findContacts(taxId, branchCode) {
  const tax = String(taxId || '').replace(/\D/g, '');
  if (tax.length !== 13) throw Object.assign(new Error('เลขผู้เสียภาษีต้องมี 13 หลัก'), { status: 400 });
  const branch = /^\d{5}$/.test(String(branchCode || '')) ? String(branchCode) : undefined; // none = every branch
  const dashed = `${tax[0]}-${tax.slice(1, 5)}-${tax.slice(5, 10)}-${tax.slice(10, 12)}-${tax[12]}`;
  const seen = new Map();
  for (const t of [tax, dashed]) {
    const data = await get('/Contacts', { taxId: t, branchCode: branch });
    for (const c of (data && data.PeakContacts && data.PeakContacts.contacts) || []) {
      if (String(c.taxNumber || '').replace(/\D/g, '') !== tax) continue;
      const b = c.branchCode || '00000';
      if (branch && b !== branch) continue;
      seen.set(c.id || c.code, { id: c.id, code: c.code, name: c.name, taxNumber: c.taxNumber, branchCode: b, type: c.type });
    }
  }
  return [...seen.values()];
}

// One contact by its PEAK code (GET /Contacts?code=). Read-only. null when PEAK has no such code.
// strict: an answer that is not a contact answer is an error, never "no such code".
async function getContactByCode(code, { signal, strict = false } = {}) {
  const k = String(code || '').trim();
  if (!k) return null;
  const data = await get('/Contacts', { code: k }, { signal });
  if (strict && !(data && data.PeakContacts)) throw fail('PEAK /Contacts: คำตอบไม่ใช่รูปแบบที่รู้จัก');
  const c = ((data && data.PeakContacts && data.PeakContacts.contacts) || []).find((x) => String(x.code || '').toUpperCase() === k.toUpperCase());
  return c ? { id: c.id, code: c.code, name: c.name, taxNumber: c.taxNumber, branchCode: c.branchCode || '00000', type: c.type } : null;
}

// New customer (POST /Contacts). Only called when accounting approves a request whose tax ID + branch
// PEAK does not have. Returns { id, code, name }.
async function createContact(contact) {
  const data = await call('/Contacts', { PeakContacts: { contacts: [contact] } }, { retries: 1 });
  const c = data && data.PeakContacts && (data.PeakContacts.contacts || [])[0];
  docOk(c);
  if (!c.code) throw fail('PEAK ไม่ส่งรหัสลูกค้ากลับมา');
  return { id: c.id, code: c.code, name: c.name };
}

// Admin check: token + one contact lookup, read-only. Works even while PEAK_MODE is off (uses prod).
// Never returns token values.
async function testConnection(taxId) {
  const was = forced;
  const target = mode() === 'off' ? 'prod' : mode();
  forced = target;
  const out = { mode: String(process.env.PEAK_MODE || 'off'), target,
    env: { connectId: !!process.env.PEAK_CONNECT_ID, password: !!process.env.PEAK_PASSWORD, userToken: !!process.env.PEAK_USER_TOKEN, webhookKey: !!process.env.PEAK_WEBHOOK_KEY } };
  try {
    clientToken = null;
    await getClientToken();
    out.token = 'ok';
    if (taxId) { const cs = await findContacts(taxId); out.contacts = cs.map((c) => `${c.code} ${c.name} (${c.branchCode})`); }
    out.ok = true;
  } catch (e) { out.ok = false; out.error = String(e.message).slice(0, 300); }
  finally { forced = was; clientToken = null; }
  return out;
}

// One quotation by PEAK id (Requests column R). Read-only.
// QTs imported from before the app carry "legacy:QO-…" until first used: PEAK's list API gives no ids,
// so the real one is looked up by document number (skipping a voided twin with the same number).
async function getQuotation(id) {
  if (String(id || '').startsWith('legacy:')) return findQuotationByCode(String(id).slice(7));
  const data = await get('/Quotations', { id });
  return ((data && data.PeakQuotations && data.PeakQuotations.quotations) || [])[0] || null;
}

async function findQuotationByCode(code) {
  const data = await get('/Quotations', { code });
  const list = (data && data.PeakQuotations && data.PeakQuotations.quotations) || [];
  return list.find((q) => q && q.id && Number(q.isVoid) !== 1 && !/void/i.test(q.status || '')) || null;
}

// A live (not voided) QT whose reference is this request ID: the app's own Draft whose answer never came
// back (PEAK slow / 5xx after it had made it). Read-only. Checked again here in case PEAK ignores the filter.
//   skip: ids / codes the request already gave up (voidedQts "code|id; …"): PEAK may still show a just-voided QT as live.
async function findQuotationByReference(ref, skip = '') {
  const gone = new Set(String(skip || '').split(/[;|]/).map((x) => x.trim().toUpperCase()).filter((x) => x && x !== '?'));
  const data = await get('/Quotations', { reference: ref });
  const up = (v) => String(v || '').trim().toUpperCase();
  const list = ((data && data.PeakQuotations && data.PeakQuotations.quotations) || [])
    .filter((x) => x && x.id && x.code && Number(x.isVoid) !== 1 && !/void/i.test(x.status || '') && [up(x.reference), up(x.referenceCode)].includes(up(ref)) && !gone.has(up(x.id)) && !gone.has(up(x.code)));
  return list.find((x) => /approve|accept/i.test(x.status || '')) || list[0] || null;
}

// Owner check before go-live: does PEAK filter /Quotations by reference? Read-only, one call.
// Returns only counts and document numbers (no amounts, no customer data).
async function probeQuotationReference(ref) {
  const data = await get('/Quotations', { reference: ref });
  const list = (data && data.PeakQuotations && data.PeakQuotations.quotations) || [];
  const up = (v) => String(v || '').trim().toUpperCase();
  const same = list.filter((x) => [up(x.reference), up(x.referenceCode)].includes(up(ref)));
  return { returned: list.length, matching: same.length, codes: same.map((x) => `${x.code} ${x.status || ''}`.trim()).slice(0, 5), otherRefs: list.filter((x) => !same.includes(x)).length };
}

// One invoice / receipt by document number (imported rows have no PEAK id). Skips a voided twin unless
// that is all there is (so a void still shows). Read-only.
// PEAK gives a voided INV's number to the next one, and reports the voided INV as "Draft" with no void flag.
// So when two documents share a number, the approved one is the live document.
async function findInvoiceByCode(code) {
  const data = await get('/Invoices', { code });
  const list = ((data && data.PeakInvoices && data.PeakInvoices.invoices) || []).filter((x) => x && x.id);
  const alive = list.filter((x) => Number(x.isVoid) !== 1 && !/void/i.test(x.status || ''));
  return alive.find((x) => /approve/i.test(x.status || '')) || alive[0] || list[0] || null;
}
async function findReceiptByCode(code) {
  const data = await get('/Receipts', { code });
  const box = data && (data.PeakReceipts || data.peakReceipts);
  const list = ((box && box.receipts) || []).filter((x) => x && x.id);
  return list.find((x) => Number(x.isVoid) !== 1 && !/void/i.test(x.status || '')) || list[0] || null;
}

// The receipt PEAK issued from an INV (the receipt's reference is the INV number). Read-only.
//   any: also a receipt still in Draft (the approved one first) — a receipt the app made whose result never came back.
async function findReceiptForInvoice(ivNo, { any = false } = {}) {
  const data = await get('/Receipts', { reference: ivNo });
  const box = data && (data.PeakReceipts || data.peakReceipts);
  const up = (v) => String(v || '').trim().toUpperCase();
  const ok = (x) => /approve/i.test(x.status || '');
  const list = ((box && box.receipts) || []).filter((x) => x && x.id && x.code && Number(x.isVoid) !== 1 && !/void/i.test(x.status || '') && (any || ok(x))
    && [up(x.reference), up(x.referenceCode)].includes(up(ivNo)));
  return list.find(ok) || list[0] || null;
}

// Classification items on one document, as { G013: 'G013-00001', G014: 'B2B-S001' } (first item per group).
//   type: 101 quotation, 102 invoice, 103 receipt. Read-only.
async function getClassifications(transactionId, type, transactionCode) {
  const data = await get('/Classification/transaction', transactionId ? { transactionId, transactionType: type } : { transactionCode, transactionType: type });
  const box = data && (data.peakClassification || data.PeakClassification || data.PeakClassifications);
  const out = {};
  for (const c of (box && box.classifications) || []) {
    const it = (c.classificationItemList || [])[0];
    if (c.classificationGroupCode && it && it.number) out[c.classificationGroupCode] = it.number;
  }
  return out;
}

// One invoice by PEAK id. Read-only.
async function getInvoice(id) {
  const data = await get('/Invoices', { id });
  return ((data && data.PeakInvoices && data.PeakInvoices.invoices) || [])[0] || null;
}

// Void one invoice (POST /Invoices/void, body { PeakInvoices: { id } }). Cannot be undone in PEAK. By id only: an INV
// number can belong to two documents (a voided one and its replacement).
async function voidInvoice(id) {
  if (!id) throw fail('ต้องระบุ id ของ INV ที่จะ void');
  const data = await call('/Invoices/void', { PeakInvoices: { id } }, { retries: 0 });
  const code = resCodeOf(data);
  if (code && String(code) !== '200') throw fail(`PEAK ไม่ยอม void: ${(data && (data.resDesc || (data.PeakInvoices || {}).resDesc)) || code}`, { peak: data });
  return true;
}

// INV as Draft, linked to its QT in PEAK (POST /Invoices/createbyquotation). PEAK puts the
// QT number in the invoice's Reference. Used only if accounting decides the app may draft INVs;
// not wired into any page yet.
//   inv: { quotationId | quotationCode, issuedDate (yyyy-mm-dd), creditTermDays, reference,
//          remark, tags, lines?: [{ productCode, description, qty, unitPrice, discount }], whtRate }
//   Without lines PEAK copies the QT lines (whole QT). With lines (an instalment) they replace them.
function buildInvoiceFromQuotation(inv, today = new Date()) {
  if (!inv.quotationId && !inv.quotationCode) throw Object.assign(new Error('ต้องมี QT id หรือเลข QT'), { status: 400 });
  const issuedDate = ymd(inv.issuedDate) || stamp(today).slice(0, 8);
  const days = Math.max(0, Number(inv.creditTermDays) || 0);
  const invoice = {
    issuedDate,
    dueDate: addDays(issuedDate, days), // credit term in days; 0 = due on the issue date
    reference: inv.reference || undefined,
    remark: inv.remark ? String(inv.remark).slice(0, 1000) : undefined,
    tags: (inv.tags || []).filter(Boolean).slice(0, 10),
    taxStatus: inv.vatMode === 'incl' ? 1 : 0,
    status: 'Draft',
  };
  if (inv.lines && inv.lines.length) {
    if (inv.lines.length > 100) throw Object.assign(new Error('PEAK รับได้ไม่เกิน 100 บรรทัดต่อเอกสาร'), { status: 400 });
    invoice.products = inv.lines.map((l) => ({
      productCode: l.productCode || undefined, description: l.description, quantity: l.qty, price: l.unitPrice,
      discount: unitDiscount(l), vatType: 3, withHoldingTaxAmount: whtOf(l, inv.whtRate, inv.vatMode === 'incl'),
    }));
  }
  return { PeakInvoices: { quotationId: inv.quotationId || undefined, quotationCode: inv.quotationId ? undefined : inv.quotationCode, invoices: invoice } };
}

async function createInvoiceFromQuotationDraft(body) {
  assertDraft(body && body.PeakInvoices && body.PeakInvoices.invoices);
  const data = await call('/Invoices/createbyquotation', body, { query: { getResult: 1 }, retries: 2 });
  const iv = data && data.PeakInvoices && [].concat(data.PeakInvoices.invoices || [])[0];
  docOk(iv);
  return { id: iv && iv.id, code: iv && iv.code, status: iv && iv.status, raw: data };
}

// Edit an INV Draft the app itself just made (POST /Invoices/edit). PEAK approves the document when
// status is left out, so it is always sent as Draft; anything not Draft is refused here.
async function editInvoiceDraft(code, invoice) {
  if (!code) throw Object.assign(new Error('ต้องมีเลข INV'), { status: 400 });
  const inv = { ...invoice, code, status: 'Draft' };
  assertDraft(inv);
  const data = await call('/Invoices/edit', { PeakInvoices: { code, invoices: inv } }, { query: { getResult: 1 }, retries: 1 });
  const iv = data && data.PeakInvoices && [].concat(data.PeakInvoices.invoices || [])[0];
  docOk(iv);
  return { id: iv && iv.id, code: iv && iv.code };
}

// Receipt from a paid invoice, as Draft (POST /Receipts/createbyinvoice). Accounting approves it in PEAK.
async function createReceiptFromInvoiceDraft(body) {
  assertDraft(body && body.PeakReceipts && body.PeakReceipts.receipts);
  const data = await call('/Receipts/createbyinvoice', body, { query: { getResult: 1 }, retries: 2 });
  const box = data && (data.PeakReceipts || data.peakReceipts);
  const rt = box && [].concat(box.receipts || [])[0];
  docOk(rt);
  return { id: rt && rt.id, code: rt && rt.code, documentLink: rt && rt.documentLink, raw: data };
}

async function getReceipt(id) {
  const data = await get('/Receipts', { id });
  const box = data && (data.PeakReceipts || data.peakReceipts);
  return ((box && box.receipts) || [])[0] || null;
}

// Where money can be received (PEAK payment methods: 1 cash, 2 bank account, 4 e-wallet), cached 1 h.
let payMethods = null;
let payNames = new Map();
// Was this PEAK payment made by cheque? PEAK has no cheque type, so the account's name decides (best effort).
async function isChequePayment(pays) {
  const codes = (pays || []).flatMap((p) => (p.payments || []).map((q) => String(q.paymentMethodCode || ''))).filter(Boolean);
  if (!codes.length) return false;
  try { await listPaymentMethods(); } catch (e) { return false; }
  return codes.some((c) => /เช็ค|cheque|check/i.test(payNames.get(c) || ''));
}
async function listPaymentMethods() {
  if (payMethods && Date.now() - payMethods.at < 3600e3) return payMethods.list;
  try {
    const box = (d) => (d && (d.PeakPaymentMethods || d.peakPaymentMethods)) || {};
    const first = box(await get('/PaymentMethods', { page: 1 }));
    const all = [...(first.paymentMethods || [])];
    const total = Number(first.totalPaymentMethod || 0), size = all.length;
    // The other pages together, not one after another (several slow pages in a row ran past the time limit).
    if (size && total > size) {
      const pages = Math.min(30, Math.ceil(total / size));
      const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => get('/PaymentMethods', { page: i + 2 })));
      for (const d of rest) all.push(...(box(d).paymentMethods || []));
    }
    const seen = new Set();
    const list = all.filter((m) => [1, 2, 4].includes(Number(m.type)) && !seen.has(m.code) && seen.add(m.code)).map((m) => ({ code: m.code, name: m.name, type: Number(m.type) }))
      .sort((a, b) => a.type - b.type || String(a.code).localeCompare(String(b.code)));
    payNames = new Map(all.map((m) => [String(m.code), String(m.name || '')]));
    payMethods = { at: Date.now(), list };
    return list;
  } catch (e) {
    if (payMethods) return payMethods.list; // PEAK slow or down: the list changes rarely, the last one is fine
    throw e;
  }
}

// Classification groups with their items (GET /Classification). Read-only.
async function listClassificationGroups() {
  const data = await get('/Classification');
  const box = data && (data.peakClassification || data.PeakClassification);
  return (box && box.classificationGroup) || [];
}

// One service by its code: searched with GET /Services/list (GET /Services only takes an id). Read-only.
async function getServiceByCode(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  return (await searchServices(c)).find((x) => String(x.code).toUpperCase() === c) || null;
}

// PEAK services for a customer type's groups (lib/types.js): code prefixes and/or a word in the name.
// [{ label, services: [{ code, name, description, unit }] }], cached 10 min per search.
const svcSearch = new Map();
async function searchServices(text) {
  const key = String(text || '').toLowerCase();
  const hit = svcSearch.get(key);
  if (hit && Date.now() - hit.at < 600e3) return hit.list;
  const out = new Map();
  // PEAK may honour limit (up to 100) or keep 10 per page: keep paging while a page comes back full and adds something new.
  let size = 0;
  for (let page = 1; page <= 40; page++) {
    const data = await get('/Services/list', { searchText: text, limit: 100, page });
    const box = data && (data.PeakServices || data.peakServices);
    const xs = (box && box.services) || [];
    const before = out.size;
    xs.forEach((x) => out.set(x.code, { id: x.id, code: x.code, name: x.name, description: x.description || '', unit: x.unit && (x.unit.nameTh || x.unit.nameEn) || '' }));
    if (page === 1) size = xs.length;
    if (!xs.length || xs.length < size || out.size === before) break;
  }
  const list = [...out.values()];
  svcSearch.set(key, { at: Date.now(), list });
  return list;
}
async function servicesForGroups(groups) {
  const { inGroup } = require('./types');
  const res = [];
  for (const g of groups || []) {
    const found = new Map();
    for (const t of [...g.prefixes, ...(g.keyword ? [g.keyword] : [])]) {
      for (const s of await searchServices(t)) if (inGroup(g, s)) found.set(s.code, s);
    }
    res.push({ label: g.label, services: [...found.values()].sort((a, b) => String(a.code).localeCompare(String(b.code))) });
  }
  return res;
}

// One service by PEAK id (the productId on a document line). Read-only; carries sellAccount.
async function getService(id) {
  const data = await get('/Services', { id });
  const box = data && (data.PeakServices || data.peakServices);
  return ((box && box.services) || [])[0] || null;
}

// Tag a document with one classification item (POST /Classification/transaction, one group per call).
//   type: 101 quotation, 102 invoice, 103 receipt
async function classify(transactionId, type, group, number) {
  return call('/Classification/transaction', { PeakClassifications: {
    transactionId, transactionType: type, classifications: { classificationGroupCode: group, classificationItemList: [{ number, percent: 100 }] },
  } }, { retries: 1 });
}

// Attach a file to a quotation / invoice (POST /Quotations|Invoices/insertfile). Max 5 MB decoded.
//   file: { name, type, data (base64) }
async function insertFile(kind, transactionId, file) {
  const K = { invoice: ['PeakInvoices', '/Invoices/insertfile'], receipt: ['PeakReceipts', '/Receipts/insertfile'], quotation: ['PeakQuotations', '/Quotations/insertfile'] };
  const [key, path] = K[kind] || K.quotation;
  return call(path, { [key]: { transactionId, file: { fileName: file.name, rawString: `data:${file.type || 'application/octet-stream'};base64,${file.data}` } } }, { retries: 1 });
}

// What a quotation says (lines + totals), as a short hash. Attaching a file or a tag doesn't change it.
function quotationSig(q) {
  if (!q) return '';
  const r = (x) => (Number(String(x ?? '').replace(/,/g, '')) || 0).toFixed(2);
  const lines = (q.products || []).map((p) => [p.productCode || p.productId || '', String(p.description || '').trim(), r(p.quantity), r(p.price), r(p.discount)].join('~'));
  const txt = [r(q.preTaxAmount), r(q.netAmount), q.contactCode || (q.contact && q.contact.code) || '', ...lines].join('|');
  return require('crypto').createHash('sha1').update(txt).digest('hex').slice(0, 16);
}

// Lines of a quotation for showing in the app (read-only view of what PEAK has now).
function quotationView(q) {
  if (!q) return null;
  const n = (x) => Number(String(x ?? '').replace(/,/g, '')) || 0;
  return {
    id: q.id, code: q.code, status: q.status, isVoid: !!(Number(q.isVoid) === 1 || /void/i.test(q.status || '')),
    issuedDate: q.issuedDate, dueDate: q.dueDate, documentLink: q.documentLink || '', taxStatus: q.taxStatus,
    preTaxAmount: n(q.preTaxAmount), vatAmount: n(q.vatAmount), netAmount: n(q.netAmount), whtAmount: n(q.withHoldingTaxAmount || q.whtAmount),
    discountTotal: n(q.discountTotal), remark: q.remark || '',
    lines: (q.products || []).map((p) => ({ code: p.productCode || '', description: p.description || '', qty: n(p.quantity), price: n(p.price), discount: n(p.discount),
      total: Math.round((n(p.quantity) * (n(p.price) - n(p.discount))) * 100) / 100 })),
  };
}

function addDays(yyyymmdd, n) {
  const d = new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8) + n));
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

// The number PEAK gives a document in its own link (…&eti=<that number in base64>&…): one per document, also when an
// INV number is used twice (a voided INV and its replacement). '' = no such link.
function linkNo(link) {
  try { const n = Buffer.from(new URL(link).searchParams.get('eti') || '', 'base64').toString(); return /^\d+$/.test(n) ? n : ''; } catch { return ''; }
}

// Every INV / credit note PEAK lists for an issue-date range (yyyymmdd). Read-only: GET /Invoices/list, /CreditNotes/list
// (checked against the live API 23/12/2026). GET /Invoices is another call: one document by number, and with dates it
// answers "no documents". A list row has the number, dates, customer, net amount and link; its id, status, pre-VAT,
// reference and remark are always null, so each document is read by itself for those (readInvoices). Without a status
// filter voided documents are left out; status: 1 draft, 2 awaiting approval, 8 voided.
// Returns { docs, truncated }. An answer that is not understood, or that ends before PEAK's own total, is an error and
// never "no documents". At most maxPages calls; a list that goes on after that comes back with truncated: true and must
// not be treated as whole. A document outside the range = PEAK ignored the dates: stop at once. signal: see request().
const LIST_PAGE = 100; // PEAK's most per page
const LIST_MAX_PAGES = 10;
const unclear = (path, what) => fail(`PEAK ${path}: ${what} หยุดไว้ก่อน ไม่นับว่าไม่มีเอกสาร`);
const boxOf = (data, box) => (data && (data[box] || data[box.charAt(0).toLowerCase() + box.slice(1)])) || {};
async function listDocs(path, box, list, total, dateStart, dateEnd, { maxPages = LIST_MAX_PAGES, status, signal } = {}) {
  const out = new Map();
  const day = (x) => String(x.issuedDate || '').replace(/-/g, '').slice(0, 8);
  for (let page = 1; page <= maxPages; page++) {
    const b = boxOf(await get(path, { dateStart, dateEnd, status, limit: LIST_PAGE, page }, { signal }), box);
    const docs = b[list], n = b[total];
    if (!Array.isArray(docs) || !Number.isInteger(n) || docs.some((x) => !x || !x.code || !day(x) || !linkNo(x.documentLink))) throw unclear(path, 'คำตอบไม่ใช่รูปแบบที่รู้จัก');
    const outside = docs.find((x) => day(x) < dateStart || day(x) > dateEnd);
    if (outside) throw Object.assign(new Error(`PEAK ${path}: ส่งเอกสารนอกช่วงวันที่มา (${outside.code} ${day(outside)}) หยุดเพื่อไม่ให้ใช้โควตา`), { status: 409 });
    const had = out.size;
    for (const x of docs) out.set(linkNo(x.documentLink), x);
    if (out.size >= n && (docs.length < LIST_PAGE || out.size === had)) return { docs: [...out.values()], truncated: false };
    if (out.size === had) throw unclear(path, `ส่งรายการมา ${had} จาก ${n} ใบ`);
  }
  return { docs: [...out.values()], truncated: true };
}
const listInvoices = (dateStart, dateEnd, o) => listDocs('/Invoices/list', 'PeakInvoices', 'invoices', 'totalInvoice', dateStart, dateEnd, o);
const listCreditNotes = (dateStart, dateEnd, o) => listDocs('/CreditNotes/list', 'PeakCreditNotes', 'creditNotes', 'totalCreditNote', dateStart, dateEnd, o);

// The full documents behind { code } or { id }: all of them when a number was used twice. [] = PEAK has none.
async function readDocs(path, box, list, query, { signal } = {}) {
  const docs = boxOf(await get(path, query, { signal }), box)[list];
  if (!Array.isArray(docs)) throw unclear(path, 'คำตอบไม่ใช่รูปแบบที่รู้จัก');
  return docs.filter(Boolean);
}
const readInvoices = (query, o) => readDocs('/Invoices', 'PeakInvoices', 'invoices', query, o);
// A credit note comes as the INV it credits (transactionId, transactionCode) with the note itself inside (transactions):
// one flat document here, the way an INV reads. By PEAK's reference; no live credit note has been read yet.
const readCreditNotes = async (query, o) => (await readDocs('/CreditNotes', 'PeakCreditNotes', 'creditNotes', query, o)).map((d) => (d.transactions && !Array.isArray(d.transactions)
  ? { ...d.transactions, preTaxAmount: d.preTaxAmount, netAmount: d.netAmount, vatAmount: d.vatAmount, invoiceId: d.transactionId, invoiceCode: d.transactionCode } : d));

module.exports = {
  listInvoices, listCreditNotes, readInvoices, readCreditNotes, linkNo, LIST_MAX_PAGES, meter, spent,
  findQuotationByCode, findQuotationByReference, probeQuotationReference, findInvoiceByCode, findReceiptByCode, findReceiptForInvoice, getClassifications,
  mode, stamp, signature, buildQuotation, createQuotationDraft, unitDiscount, addDays,
  findContacts, getContactByCode, createContact, listClassificationGroups, getServiceByCode, searchServices, servicesForGroups, createReceiptFromInvoiceDraft, getReceipt, listPaymentMethods, isChequePayment, getQuotation, getInvoice, voidInvoice, getService, classify, insertFile, buildInvoiceFromQuotation, createInvoiceFromQuotationDraft, editInvoiceDraft,
  quotationSig, quotationView, getClientToken, testConnection, _test: { resCodeOf, assertDraft, reset: () => { clientToken = null; tokenFetch = null; } },
};
