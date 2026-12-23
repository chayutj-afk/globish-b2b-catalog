// Data health: is what the app works from up to date and complete?
// The app has no live link to PEAK or Whitehouse, so this collects the signs that a copy is stale,
// the PEAK webhook went quiet, items are stuck, or the sheet layout changed. Shown on /users (admins) and sent once a day to Google Chat when anything is wrong.

const hub = require('./hub');

// "dd/MM/yyyy HH:mm" (Bangkok) or "yyyy-mm-dd…" → ms (UTC), or null.
function when(s) {
  s = String(s || '').trim();
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/.exec(s);
  if (m) return Date.UTC(+m[3] > 2400 ? +m[3] - 543 : +m[3], +m[2] - 1, +m[1], +(m[4] || 0) - 7, +(m[5] || 0));
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}))?/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0) - 7, +(m[5] || 0));
  return null;
}
const H = 3600e3, D = 24 * H;
const ago = (ms, now) => { if (ms === null) return '(ไม่พบเวลา)'; const h = (now - ms) / H; return h < 1 ? 'ไม่ถึง 1 ชม.' : h < 48 ? `${Math.round(h)} ชม.` : `${Math.round(h / 24)} วัน`; };
const latest = (rows, k) => rows.reduce((m, r) => { const t = when(r[k]); return t !== null && (m === null || t > m) ? t : m; }, null);

// Limits (days) after which a copy counts as stale; tune here.
const STALE = { wh: 14, hook: 3 };

async function collect(now = Date.now()) {
  const items = [];
  const add = (level, area, title, detail = '', fix = '') => items.push({ level, area, title, detail, fix });
  const unread = new Set(); // defaults standing in for a table that could not be read
  const safe = async (p, d) => { try { return await p; } catch (e) { add('bad', 'ระบบ', 'อ่านข้อมูลไม่ได้', e.message); unread.add(d); return d; } };

  const typed = hub.stores('PeakHistory'); // the deal type step runs only where the PEAK history can be kept
  const [layout, , wh, , , reqs, ivs, rts, edits, invs, log, history] = await Promise.all([
    safe(hub.layoutReport(), {}), Promise.resolve(null), safe(hub.readTable('WHPackages', { cache: 60e3 }), []),
    Promise.resolve(null), Promise.resolve(null), safe(hub.readTable('Requests', { cache: 60e3 }), []),
    safe(hub.readTable('InvoiceRequests', { cache: 60e3 }), []), safe(hub.readTable('ReceiptRequests', { cache: 60e3 }), []), safe(hub.readTable('EditRequests', { cache: 60e3 }), []),
    safe(hub.readTable('Invoices', { cache: 60e3 }), []), safe(hub.readTable('SyncLog', { cache: 60e3 }), []),
    typed ? safe(hub.readTable('PeakHistory', { cache: 60e3 }), []) : [],
  ]);

  // 0. Database (Neon): the sheet is only a backup copy; say when parts of it are behind.
  if (hub.pgMode()) {
    const dirty = await hub.pg().dirtyTabs().catch((e) => { add('bad', 'ฐานข้อมูล', 'อ่านสถานะฐานข้อมูลไม่ได้', e.message); return []; });
    if (!hub.pg().shadowOn()) add('ok', 'ฐานข้อมูล', 'ข้อมูลอยู่ในฐานข้อมูล (ไม่ได้เขียนสำเนาลงชีต)');
    else if (dirty.length) add('warn', 'ฐานข้อมูล', `สำเนาในชีตยังไม่ตรงกับฐานข้อมูล ${dirty.length} แท็บ`, dirty.map((d) => d.tab).join(', '), 'ระบบซ่อมให้เองวันละครั้ง หรือกด "🔧 ซ่อมสำเนาในชีต" ในกล่องสุขภาพข้อมูลหน้าแรก');
    else add('ok', 'ฐานข้อมูล', 'ข้อมูลอยู่ในฐานข้อมูล สำเนาในชีตตรงกัน');
  }

  // 1. Sheet layout
  const broken = Object.entries(layout).filter(([, p]) => p);
  // Database mode: the app keeps saving; only the sheet copy of that tab waits until the columns are put back.
  if (broken.length && hub.pgMode()) broken.forEach(([t, p]) => add('warn', 'สำเนาในชีต', `แท็บ ${t} ในชีตสำรองอ่าน/เขียนไม่ได้ (แอปยังบันทึกลงฐานข้อมูลตามปกติ)`, p, 'แก้หัวคอลัมน์ในชีตให้ตรงเดิม แล้วกด "ซ่อมสำเนาในชีต"'));
  else if (broken.length) broken.forEach(([t, p]) => add('bad', 'Revenue Hub', `คอลัมน์แท็บ ${t} ไม่ตรง แอปหยุดบันทึกแท็บนี้`, p, 'แก้หัวคอลัมน์/ย้ายคอลัมน์กลับให้ตรงเดิม'));
  else add('ok', 'Revenue Hub', 'โครงคอลัมน์ทุกแท็บตรงกับที่แอปใช้');

  // 2. Copies of outside data
  // Customers come from PEAK directly (no copy): just say whether the PEAK API is on.
  const pm = require('./peak').mode();
  add(pm === 'off' ? 'warn' : 'ok', 'PEAK API', pm === 'off' ? 'ยังไม่ได้เปิดการเชื่อมต่อ PEAK API (PEAK_MODE = off): ค้นหาลูกค้าและสร้างเอกสารอัตโนมัติไม่ได้' : `เชื่อมต่อ PEAK API แล้ว (${pm})`, '', pm === 'off' ? 'ตั้ง PEAK_MODE = prod ใน Vercel' : '');
  const wAt = latest(wh, 'updatedAt');
  add(wAt === null || now - wAt > STALE.wh * D ? 'warn' : 'ok', 'สำเนาข้อมูล', `แพ็กเกจ Whitehouse ${wh.length.toLocaleString()} รายการ · อัปเดต ${ago(wAt, now)}${wAt === null ? '' : 'ที่แล้ว'}`,
    '', 'นำเข้าใหม่ที่หน้า "แพ็กเกจ WH"');
  const users = await hub.readTable('Users', { cache: 60e3 }).catch(() => []);
  const waiting = users.filter((u) => u.role === 'pending');
  if (waiting.length) add('warn', 'ผู้ใช้', `ผู้ใช้รอเปิดสิทธิ์ ${waiting.length} คน`, waiting.slice(0, 5).map((u) => u.email).join(', ') + (waiting.length > 5 ? ' …' : ''), 'เปิดสิทธิ์ที่หน้าจัดการผู้ใช้ (เลือก Role และทีม)');
  // Groups picked per seller (e.g. Sales Performance): sellers who have none set.
  const cr = require('./classrules');
  const rules = await cr.load(users).catch(() => ({}));
  for (const [g, r] of Object.entries(rules).filter(([, x]) => x.mode === 'seller')) {
    const n = users.filter((u) => !r.users[String(u.email).toLowerCase()] && (u.role === 'sales' || u.role === 'lead') && u.lastLogin).length;
    if (n) add('warn', 'กลุ่มจัดประเภท', `เซล ${n} คนยังไม่ได้ตั้ง ${g} (รายเซล)`, `เอกสารของคนเหล่านี้จะไม่มีแท็ก ${g}`, 'ตั้งที่หน้าจัดการผู้ใช้');
  }

  // 3. The scheduled "PEAK QT sync" (Claude + PEAK MCP) was turned off on 14/12/2026: the app makes QT Drafts
  // itself (PEAK API) and PEAK's webhook brings approvals, edits, voids and new documents. Watch the webhook instead:
  // days without a single event from PEAK usually mean the webhook or its key stopped working.
  const hooks = log.filter((r) => r.source === 'peak-webhook');
  const lastHook = latest(hooks, 'at');
  if (pm !== 'off') add(lastHook === null || now - lastHook > STALE.hook * D ? 'warn' : 'ok', 'PEAK webhook', lastHook === null ? 'ยังไม่เคยได้รับแจ้งจาก PEAK (webhook)' : `PEAK แจ้งเข้ามาล่าสุด ${ago(lastHook, now)}ที่แล้ว`,
    'PEAK แจ้งการอนุมัติ / แก้ / void เอกสารผ่าน webhook', `ถ้าเงียบเกิน ${STALE.hook} วันทั้งที่มีการออกเอกสาร: ตรวจ webhook ใน PEAK และ PEAK_WEBHOOK_KEY ใน Vercel`);

  // 4. Stuck items
  const older = (r, k, ms) => { const t = when(r[k]); return t !== null && now - t > ms; };
  const stuck = (rows, test, title, fix, level = 'warn') => { const xs = rows.filter(test); if (xs.length) add(level, 'งานค้าง', `${title} (${xs.length})`, xs.slice(0, 5).map((x) => x.requestId || x.ivRequestId || x.rtRequestId || x.editId).join(', ') + (xs.length > 5 ? ' …' : ''), fix); };
  stuck(reqs, (r) => r.status === 'qt_creating' && older(r, 'updatedAt', 2 * H), 'QT ค้างที่ "กำลังสร้างใน PEAK"', 'ดูใน PEAK ว่ามี QT อ้างอิงเลขคำขอนี้หรือยัง แล้วแจ้งผู้ดูแลระบบ', 'bad');
  stuck(reqs, (r) => r.status === 'approved' && older(r, 'updatedAt', 14 * H), 'อนุมัติแล้วแต่ยังไม่มี QT', require('./peak').mode() === 'off' ? 'เปิดการเชื่อมต่อ PEAK API (PEAK_MODE) ระบบจึงจะสร้าง QT ได้' : 'หน้ารออนุมัติ › กด "↻ ลองสร้างอีกครั้ง"');
  stuck(reqs, (r) => ['needs_contact', 'needs_service_code', 'needs_review', 'qt_error'].includes(r.status), 'คำขอ QT รอฝ่ายบัญชีแก้ปัญหา', 'เปิดหน้ารออนุมัติ');
  stuck(reqs, (r) => r.status === 'new' && older(r, 'createdAt', D), 'คำขอ QT รออนุมัติเกิน 1 วัน', 'หน้ารออนุมัติ');
  stuck(reqs, (r) => r.status === 'qt_draft' && older(r, 'updatedAt', 2 * D), 'QT Draft รออนุมัติใน PEAK เกิน 2 วัน', 'อนุมัติใน PEAK');
  stuck(ivs, (r) => ['new', 'iv_draft'].includes(r.status) && older(r, 'createdAt', 2 * D), 'คำขอ INV ค้างเกิน 2 วัน', 'หน้ารออนุมัติ');
  stuck(ivs, (r) => r.status === 'iv_issued' && !r.peakIvNo, 'INV ออกแล้วแต่ไม่มีเลข INV', 'ใส่เลข INV', 'bad');
  stuck(rts, (r) => r.status === 'new' && older(r, 'createdAt', 2 * D), 'คำขอใบเสร็จค้างเกิน 2 วัน', 'หน้ารออนุมัติ');
  stuck(edits, (r) => r.status === 'new' && older(r, 'createdAt', 2 * D), 'คำขอแก้ไขเอกสารค้างเกิน 2 วัน', 'หน้ารออนุมัติ');
  // One PEAK document must belong to one request and one AR row (a Draft tied to the wrong request shows up here).
  const dupBy = (rows, key, alive) => { const m = new Map(); rows.filter((x) => x[key] && alive(x)).forEach((x) => m.set(x[key], (m.get(x[key]) || []).concat(x))); return [...m.values()].filter((g) => g.length > 1); };
  const dupReq = dupBy(ivs, 'peakIvId', (x) => !['rejected', 'iv_void'].includes(x.status));
  if (dupReq.length) add('bad', 'งานค้าง', `INV ใบเดียวใน PEAK ถูกผูกกับคำขอมากกว่า 1 ใบ (${dupReq.length})`, dupReq.slice(0, 5).map((g) => g.map((x) => x.ivRequestId).join(' = ')).join(' · '), 'เทียบกับ INV ใน PEAK แล้วตั้งคำขอที่ไม่ใช่เจ้าของกลับเป็นรอสร้าง INV');
  const dupAr = dupBy(invs, 'peakIvId', (x) => x.docStatus !== 'Cancelled');
  if (dupAr.length) add('bad', 'งานค้าง', `INV ใบเดียวใน PEAK อยู่ในหน้าติดตามหนี้มากกว่า 1 แถว (${dupAr.length})`, dupAr.slice(0, 5).map((g) => g.map((x) => x.ivNo).join(' = ')).join(' · '), 'ยอดค้างรับเกินจริง: เหลือแถวที่เลขตรงกับ PEAK');
  stuck(ivs, (r) => r.status === 'iv_creating' && older(r, 'updatedAt', 10 * 60e3), 'คำขอ INV ค้างที่ "กำลังสร้าง INV"', 'หน้ารออนุมัติ › ใบแจ้งหนี้ › ค้างที่ขั้นสร้าง INV', 'bad');
  const issuedNoAr = ivs.filter((r) => r.status === 'iv_issued' && r.peakIvNo && !invs.some((a) => String(a.ivNo).toUpperCase() === String(r.peakIvNo).toUpperCase()));
  if (issuedNoAr.length) add('bad', 'งานค้าง', `INV ออกแล้วแต่ไม่อยู่ในหน้าติดตามหนี้ (${issuedNoAr.length})`, issuedNoAr.slice(0, 5).map((r) => r.peakIvNo).join(', '), 'แจ้งผู้ดูแลระบบ');
  const legacy = invs.filter((r) => r.docStatus === 'Active' && !r.paidDate && r.followStatus === 'ตรวจสถานะกับ PEAK (ข้อมูลเก่า)').length;
  if (legacy) add('warn', 'งานค้าง', `INV ข้อมูลเก่ารอตรวจสถานะ (${legacy})`, 'PEAK ไม่ได้บันทึกรับเงิน จึงตรวจอัตโนมัติไม่ได้', 'บัญชีตรวจเองที่หน้าติดตามหนี้ › ข้อมูลเก่ารอตรวจ: บันทึกรับเงิน หรือเปลี่ยนสถานะเป็นยกเลิก');
  if (!items.some((i) => i.area === 'งานค้าง')) add('ok', 'งานค้าง', 'ไม่มีงานค้างผิดปกติ');

  // 5. Deal types: runs cut off by the time limit that no later run has made good, and INVs left out of the monthly KPI
  // export because no type was ever computed. Not counted (null) when a table could not be read: never a false 0.
  let dealType = null;
  if (typed && ![reqs, invs, log, history].some((x) => unread.has(x))) try {
    const s = await require('./dealtype').status({ invoices: invs, history, requests: reqs }, log);
    dealType = { refreshTimeout: s.timeouts.length, refreshFailed: s.failures.length, stale: s.stale.length, noComputed: s.noComputed.length, noComputedOlder: s.noComputedOlder };
    const names = (xs) => xs.slice(0, 5).map((x) => `${x.ivNo} (ดีล ${x.dealKey})`).join(', ') + (xs.length > 5 ? ' …' : '');
    // Each line warns about its own count only. The timeout count is always shown; the other two only when there are any.
    const next = 'รอบคำนวณถัดไป (มี INV ใหม่ แก้ void หรือดึงประวัติ) ทำต่อให้เอง ถ้ายังค้างข้ามวัน แจ้งผู้ดูแลระบบให้คำนวณใหม่ (db_dealtype_recompute)';
    add(dealType.refreshTimeout ? 'warn' : 'ok', 'ประเภทดีล', `refresh_timeout ที่ยังไม่ถูกคำนวณตามทัน (${dealType.refreshTimeout})`, '', next);
    if (dealType.refreshFailed) add('warn', 'ประเภทดีล', `refresh_failed ที่ยังไม่ถูกคำนวณตามทัน (${dealType.refreshFailed})`, '', next);
    if (dealType.stale) add('warn', 'ประเภทดีล', `INV ที่ประเภทในระบบยังไม่ตรงผลคำนวณ (${dealType.stale})`, names(s.stale), next);
    add(dealType.noComputed ? 'warn' : 'ok', 'ประเภทดีล', `INV ที่ยังไม่มีประเภทดีลจากระบบ (no-computed-dealtype) (${dealType.noComputed})`,
      [dealType.noComputed && `ไม่ถูกนับใน KPI: ${names(s.noComputed)}`, dealType.noComputedOlder && `ก่อน 01/07/2026 อีก ${dealType.noComputedOlder} ใบ (นอกช่วงที่ตกลงให้คำนวณ)`].filter(Boolean).join(' · '),
      'แจ้งผู้ดูแลระบบให้คำนวณใหม่ (db_dealtype_recompute)');
  } catch (e) { add('bad', 'ประเภทดีล', 'ตรวจประเภทดีลไม่ได้', e.message); }

  const order = { bad: 0, warn: 1, ok: 2 };
  items.sort((a, b) => order[a.level] - order[b.level]);
  return { at: hub.sheetDateTime(new Date(now)), bad: items.filter((i) => i.level === 'bad').length, warn: items.filter((i) => i.level === 'warn').length, items, dealType };
}

function digest(h) {
  const xs = h.items.filter((i) => i.level !== 'ok');
  if (!xs.length) return '';
  return [`🩺 สุขภาพข้อมูล Sales Desk (${h.at}): ผิดปกติ ${h.bad} · ควรดู ${h.warn}`,
    ...xs.slice(0, 15).map((i) => `${i.level === 'bad' ? '⛔' : '⚠️'} ${i.title}${i.detail ? ': ' + i.detail : ''}`),
    xs.length > 15 ? `…และอีก ${xs.length - 15} รายการ` : '', 'ดูทั้งหมดที่หน้าจัดการผู้ใช้ › สุขภาพข้อมูล'].filter(Boolean).join('\n');
}

// One result per instance for a minute: the panel sits on the home page, so several people opening it
// together would otherwise repeat every read.
let last = null;
async function collectCached(fresh) {
  if (!fresh && last && Date.now() - last.at < 60e3) return last.p;
  const p = collect();
  last = { at: Date.now(), p };
  p.catch(() => { last = null; });
  return p;
}
module.exports = { collectCached, collect, digest, when };
