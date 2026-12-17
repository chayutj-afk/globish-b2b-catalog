const rules = require('../paper-rules');
// A shipment belongs to its existing request. Follow-ups are events, never new documents.
const hub = require('./hub');
const { can, visibility } = require('./users');
const notify = require('./notify');
const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
const labels = {
  paper_lookup: 'ขอบัญชีตรวจเอกสารใน PEAK', paper_answer: 'ผลตรวจสอบเอกสาร',
  original_requested: 'ขอส่ง INV', rt_original_edited: 'แก้ไขผู้รับหรือที่อยู่ใบเสร็จ',
  rt_original_requested: 'ขอส่งใบเสร็จ',
  original_not_needed: 'ยกเลิกการส่ง', original_sent: 'ส่ง INV แล้ว', rt_sent: 'ส่งใบเสร็จแล้ว',
  paper_follow: 'ติดตามการส่ง', paper_missing: 'แจ้งว่ายังไม่ได้รับ', paper_resolved: 'บัญชีตรวจสอบแล้ว',
};
function state(row, rt) {
  if (!rt) return row.originalStatus === 'requested' ? 'waiting' : row.originalStatus === 'sent' ? 'sent' : 'new';
  if (row.sentStatus === 'waiting') return 'waiting';
  return row.sentStatus === 'sent' && (/ตัวจริง/.test(row.deliveryChannel) || row.trackingNo) ? 'sent' : 'new';
}
function days(at, now) {
  function date(s) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
    return m ? Date.UTC(+m[3], +m[2]-1, +m[1]) : NaN;
  }
  const n = (date(now)-date(at))/86400000;
  return Number.isFinite(n) ? Math.max(0,n) : null;
}
function collect(ivs, rts, logs, sees, user, now) {
  const events = new Map(), docs = new Map(), owners = new Map();
  const approve = can(user,'approve');
  for (const l of logs) {
    if (!Object.hasOwn(labels,l.event)) continue;
    if (!events.has(l.reference)) events.set(l.reference, []);
    events.get(l.reference).push({ at:l.at, event:l.event, label:labels[l.event],
      note:['paper_resolved','paper_answer'].includes(l.event) ? String(l.detail).split(' · ').slice(1).join(' · ') : '' });
  }
  for (const [rt, rows] of [[false,ivs],[true,rts]]) for (const r of rows) {
    const no = rt ? r.peakRtNo : r.peakIvNo;
    const id = rt ? r.rtRequestId : r.ivRequestId;
    if (!id || !no || r.status !== (rt ? 'issued' : 'iv_issued') || !sees(r.requestedBy)) continue;
    const history = events.get(id) || [];
    const status = state(r,rt);
    const requested = rt ? history.find(e => e.event === 'rt_original_requested')?.at || (status === 'waiting' ? r.createdAt : '') : r.originalRequestedAt;
    const last = history.at(-1);
    const review = status === 'sent' && last?.event === 'paper_missing';
    const doc = { id, no, rt, company:rt ? r.billName : r.company, ref:rt ? r.refDoc : r.qtNo,
      held:status==='waiting' && !rules.destination(r,rt).ready, status, requested, days:status === 'waiting' ? days(requested,now) : null,
      sent:status === 'sent' ? (rt ? r.sentAt : r.originalSentAt) : '', tracking:r.trackingNo,
      address:rt ? r.deliveryAddress : r.originalAddress, recipient:rt ? '' : r.originalRecipient,
      review:!!review, history, editable:approve || (can(user,'request') && (rt || user.email === r.requestedBy)) };
    const key = rt + ':' + rules.key(no);
    const old = docs.get(key);
    const rank = d => d.review ? 3 : d.status === 'sent' ? 2 : d.status === 'waiting' ? 1 : 0;
    if (!old || rank(doc) >= rank(old)) { docs.set(key, doc); owners.set(key,String(r.requestedBy).toLowerCase()); }
  }
  // Missing-number reports have no shipping authority. Never expose another seller's record.
  for (const [id, history] of events) {
    const match = /^PAPER:(RT|IV):([A-Z0-9./_-]+):(.+)$/.exec(id);
    if (!match || (!approve && match[3] !== user.email)) continue;
    const rt = match[1] === 'RT', no = match[2], key = rt + ':' + rules.key(no);
    const existing = docs.get(key);
    if (existing && owners.get(key) === match[3]) {
      if (approve || user.email === match[3]) existing.history.unshift(...history);
      continue;
    }
    const review = history.at(-1).event !== 'paper_answer';
    docs.set(id,{id,rt,no,lookup:true,review,status:review?'review':'answered',
      company:approve ? 'ผู้แจ้ง ' + match[3] : 'แจ้งตรวจเอกสารนอกระบบ', requested:history[0].at,
      history, editable:approve, answer:review?'':history.at(-1).note});
  }
  return [...docs.values()].reverse();
}
async function list(user) {
  if (!can(user,'approve') && !can(user,'request')) fail('ไม่มีสิทธิ์',403);
  const [ivs,rts,logs,sees] = await Promise.all([hub.readTable('InvoiceRequests'),hub.readTable('ReceiptRequests'),hub.readTable('SyncLog'),visibility(user)]);
  return collect(ivs,rts,logs,sees,user,hub.sheetDateTime());
}
async function follow(user,b) {
  const docs = await list(user);
  if (b.action === 'paper_lookup') {
    const no = rules.number(b.no,b.rt);
    if (!no || typeof b.rt !== 'boolean') fail('กรอกเลขเต็มให้ตรงประเภท เช่น IV-20261200001 หรือ RT-20261200001',400);
    const prior = docs.find(d => d.rt === b.rt && rules.key(d.no) === rules.key(no));
    if (prior && prior.status !== 'answered') fail('มีรายการแล้ว กรุณาเปิดรายการเดิม');
    const reference = 'PAPER:' + (b.rt ? 'RT:' : 'IV:') + no + ':' + user.email;
    await hub.appendRows('SyncLog',[{at:hub.sheetDateTime(),source:'catalog',event:'paper_lookup',reference,detail:user.email}]);
    const notified = await notify.chat(labels.paper_lookup + ' · ' + (b.rt?'ใบเสร็จ ':'INV ') + no + ' · ' + notify.link('paper','ตรวจสอบ',{q:no})).catch(()=>false);
    return {ok:true,notified};
  }
  const doc = docs.find(d => d.id === b.id);
  if (!doc || !doc.editable) fail('ไม่พบเอกสาร',404);
  const action = b.action;
  const note = String(b.note || '').trim().slice(0,300);
  if (doc.lookup) {
    if (!can(user,'approve') || !doc.review) fail('รายการนี้ปิดแล้วหรือไม่มีสิทธิ์',403);
    if (action === 'paper_check') {
      const peak = require('./peak');
      if (peak.mode() === 'off') fail('ยังไม่ได้เปิดการเชื่อมต่อ PEAK ให้ตรวจด้วยตนเอง');
      const result = await (doc.rt ? peak.findReceiptByCode(doc.no) : peak.findInvoiceByCode(doc.no));
      const exact = result && rules.key(result.code) === rules.key(doc.no);
      return {ok:true,check:!exact ? 'ไม่พบเลขตรงกันใน PEAK กรุณาตรวจเลขอีกครั้ง' :
        require('./peaksync').isApproved(result) && !/unapprove|not.approve|disapprove/i.test(result.status) ? 'พบเอกสารอนุมัติใน PEAK ตรวจลูกค้าและสิทธิ์ แล้วนำเข้าเพื่อขอส่งจากรายการจริง' :
        'พบเอกสารที่ยังไม่อนุมัติหรือยกเลิก ห้ามจัดส่ง'};
    }
    if (action !== 'paper_answer' || !note) fail('กรุณาใส่ผลตรวจสอบ');
  } else if (action === 'paper_resolved') {
    if (!can(user,'approve')) fail('เฉพาะบัญชี',403);
    if (!doc.review || !note) fail('กรุณาตรวจสถานะและใส่ผลการตรวจสอบ');
  } else if (action === 'paper_missing') {
    if (doc.status !== 'sent' || doc.review) fail('สถานะเปลี่ยนหรือแจ้งไปแล้ว');
  } else if (action !== 'paper_follow' || doc.status !== 'waiting' || doc.held) fail('ไม่มีงานรอส่ง');
  const at = hub.sheetDateTime();
  if (action === 'paper_follow' && doc.history.at(-1)?.event === action && doc.history.at(-1).at === at) fail('ติดตามแล้วในนาทีนี้');
  await hub.appendRows('SyncLog',[{ at, source:'catalog', event:action, reference:doc.id,
    detail:user.email + (['paper_resolved','paper_answer'].includes(action) ? ' · ' + note : '') }]);
  const notified = await notify.chat(labels[action] + ' · ' + notify.co(doc.no) + ' · ' + notify.co(doc.company) + ' · ' + notify.link('paper', 'ตรวจสอบการจัดส่ง',{q:doc.no})).catch(() => false);
  return {ok:true, notified};
}
module.exports = { list, follow, collect, state };
