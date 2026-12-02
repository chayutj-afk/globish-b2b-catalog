// Users, roles and permissions (Revenue Hub "Users" tab; every sign-in is recorded).
// A new person starts as 'pending': signed in, but nothing in the app works until an admin gives a role
// on /users (or adds the person there before the first sign-in).
// A role is a fixed set of permissions (ROLE_PERMS); admins can add extra permissions per person (column J).
// Team (column H: b2b / b2c / both) limits the B2B catalog and what a หัวหน้าเซล sees.
// finance@ / chayut.j@ (and ADMIN_EMAILS) are always Admin and can't be changed from the app.

const hub = require('../core/hub');
const session = require('../core/session');

const bad = (m, status = 400) => Object.assign(new Error(m), { status });

// Roles = a fixed set of permissions; admins can add extra permissions per person (Users column J).
//   'op' is the internal value for Accounting (kept so existing rows stay valid).
const ROLES = ['sales', 'lead', 'operation', 'op', 'collector', 'staff', 'admin'];
const ROLE_LABEL = { sales: 'Sales', lead: 'หัวหน้าเซล', operation: 'Product / Operation', op: 'บัญชี', collector: 'ตามหนี้', staff: 'พนักงาน (ขอซื้อ / เบิกคืนเท่านั้น)', admin: 'Admin' };
const PERMS = {
  request: 'ขอ QT / INV / ใบเสร็จ',
  catalog: 'ดู B2B Catalog',
  catalog_edit: 'แก้ Catalog / Key H.S.',
  team_view: 'เห็นคำขอของทั้งทีม',
  approve: 'อนุมัติเอกสาร (QT / INV / ใบเสร็จ / ขอแก้ไข / ตัวจริง)',
  ar_view: 'ดูหน้าติดตามหนี้',
  ar: 'บันทึกติดตามหนี้ / รับเงิน',
  import: 'นำเข้าแพ็กเกจ WH',
  users: 'จัดการผู้ใช้',
  pr: 'ขอซื้อ (PR) / เบิกคืนค่าใช้จ่าย',
};
const ROLE_PERMS = {
  sales: ['request', 'catalog', 'pr'],
  lead: ['request', 'catalog', 'team_view', 'ar_view', 'pr'],
  operation: ['request', 'catalog', 'catalog_edit', 'pr'],
  op: ['request', 'catalog', 'team_view', 'approve', 'ar_view', 'ar', 'import', 'pr'],
  collector: ['ar_view', 'ar', 'pr'],
  // Everyone else at Globish: only purchase requests and reimbursements.
  staff: ['pr'],
  admin: Object.keys(PERMS),
};
// 'pending' = waiting for an admin to give a role (also what an admin sets to switch someone off).
const PENDING = 'pending';
ROLE_LABEL[PENDING] = 'รอเปิดสิทธิ์'; ROLE_PERMS[PENDING] = [];
const roleVal = (r) => (ROLES.includes(r) || r === PENDING ? r : 'sales');
const TEAMS = ['b2b', 'b2c', 'both'];
const teamVal = (t) => (TEAMS.includes(String(t || '').toLowerCase()) ? String(t).toLowerCase() : 'both');
const extraVal = (v) => String(v || '').split(/[,\s]+/).filter((p) => PERMS[p]);

let cache = null; // { at, rows } per instance, 30 s
async function rows(fresh) {
  if (!fresh && cache && Date.now() - cache.at < 30e3) return cache.rows;
  // Two sign-ins at the same moment can append the same new user twice; the first row wins.
  const seen = new Set();
  const r = (await hub.readTable('Users')).filter((x) => {
    const e = String(x.email || '').toLowerCase();
    if (!e || seen.has(e)) return false;
    seen.add(e); return true;
  });
  cache = { at: Date.now(), rows: r };
  return r;
}

// Effective permissions. B2C-team people don't see the B2B catalog unless they can edit it.
function permsFor({ role, team, extra, admin }) {
  const p = new Set(admin ? ROLE_PERMS.admin : [...(ROLE_PERMS[role] || []), ...(extra || [])]);
  if (team === 'b2c' && !p.has('catalog_edit') && !p.has('approve') && !admin) p.delete('catalog');
  if (p.has('ar')) p.add('ar_view');
  return [...p];
}

// → { role, team, extra }
async function accessOf(email) {
  const e = String(email || '').toLowerCase();
  // The name in the Users tab is the one written on documents (the Google account name can differ:
  // "Atchariya (Pupae) Veing-in" vs "Atchariya (Pupae)"), so every request of one person reads the same.
  const named = (row) => (row && row.name && row.name.toLowerCase() !== e ? { name: row.name } : {});
  if (session.isAdmin(e)) {
    const row = await rows().then((r) => r.find((x) => x.email.toLowerCase() === e)).catch(() => null);
    return { role: 'admin', team: 'both', extra: [], ...named(row) };
  }
  try {
    const row = (await rows()).find((x) => x.email.toLowerCase() === e);
    if (!row) return { role: PENDING, team: 'both', extra: [] }; // signed in, not yet in the Users tab
    return { role: roleVal(row.role), team: teamVal(row.team), extra: row.role === PENDING ? [] : extraVal(row.perms), ...named(row) };
  } catch (err) {
    console.error('Users read failed', err);
    return { role: 'sales', team: 'b2c', extra: [] }; // fail closed
  }
}
// A document's PEAK link is for people outside accounting only once the document is final: the page
// behind the link is where the PDF is downloaded, and a Draft can still change (even its number).
// Accounting (approve) always gets the link. `final` = statuses in which the document is approved.
const DOC_FINAL = { QT: ['qt_approved', 'accepted', 'iv_requested'], INV: ['iv_issued'], RT: ['issued'] };
function docLinkFor(user, kind, row) {
  if (can(user, 'approve') || DOC_FINAL[kind].includes(row.status)) return row;
  return row.peakDocLink ? { ...row, peakDocLink: '' } : row;
}
async function roleOf(email) { return (await accessOf(email)).role; }

const can = (u, perm) => !!u && (u.admin === true || (Array.isArray(u.perms) && u.perms.includes(perm)));
const seesCatalog = (u) => can(u, 'catalog');
const catalogOp = (u) => can(u, 'catalog_edit');

// Who's requests can this user see? own, all (approve), or the same team (team_view).
async function visibility(u) {
  if (can(u, 'approve') || u.admin) return () => true;
  if (!can(u, 'team_view')) return (email) => String(email).toLowerCase() === u.email;
  if (u.team === 'both') return () => true;
  const teams = new Map((await rows()).map((x) => [x.email.toLowerCase(), teamVal(x.team)]));
  return (email) => { const e = String(email).toLowerCase(); return e === u.email || [u.team, 'both'].includes(teams.get(e) || 'both'); };
}

// Async replacement for session.requireUser: role and permissions come from the Users tab.
//   requireUser(req, { perm: 'approve' }) → 403 without it. { role: 'op' } is the older form (= approve).
async function requireUser(req, { role, perm, allowPending } = {}) {
  const u = session.requireUser(req);
  Object.assign(u, await accessOf(u.email));
  // Only /api/auth/me answers a pending user (so the page can say "waiting for an admin").
  if (u.role === PENDING && !session.isAdmin(u.email) && !allowPending) throw Object.assign(bad('บัญชีของคุณรอผู้ดูแลระบบเปิดสิทธิ์ก่อนใช้งาน', 403), { extra: { pending: true } });
  u.admin = session.isAdmin(u.email) || u.role === 'admin';
  u.perms = permsFor(u);
  u.catalog = seesCatalog(u);
  u.catalogOp = catalogOp(u);
  const need = perm || (role === 'op' ? 'approve' : role);
  if (need && !can(u, need)) throw bad(`ไม่มีสิทธิ์: ${PERMS[need] || need} (ขอสิทธิ์จากผู้ดูแลที่หน้าจัดการผู้ใช้)`, 403);
  return u;
}

// Called on every sign-in. Never blocks the login if the sheet is unavailable.
async function touch(email, name, googleId) {
  try {
    const e = String(email || '').toLowerCase();
    const now = hub.sheetDateTime();
    const all = await rows(true);
    const row = all.find((x) => x.email.toLowerCase() === e);
    // The name an admin set ("ชื่อจริง (ชื่อเล่น)" as in PEAK Sales Performance) is kept; Google's name only fills a blank.
    const gid = /^\d{6,30}$/.test(String(googleId || '')) ? String(googleId) : '';
    if (row) await hub.updateRow('Users', row._row, { name: row.name && row.name !== row.email ? row.name : name || row.name, lastLogin: now, ...(row.firstLogin ? {} : { firstLogin: now }), ...(gid && row.googleId !== gid ? { googleId: gid } : {}) });
    else {
      const admin = session.isAdmin(e);
      await hub.appendRows('Users', [{ email: e, name: name || e, role: admin ? 'admin' : PENDING, firstLogin: now, lastLogin: now, updatedBy: '', updatedAt: '', team: 'both', googleId: gid }]);
      if (!admin) { const n = require('../core/notify'); await n.finance(`👤 ผู้ใช้ใหม่รอเปิดสิทธิ์ · ${name || e} (${e}) · ${n.link('users', 'เปิดสิทธิ์')}`).catch(() => {}); }
    }
    cache = null;
  } catch (err) {
    console.error('Users touch failed', err);
  }
}

async function list() {
  return (await rows(true)).map(({ _row, ...r }) => {
    const fixed = session.isAdmin(r.email);
    const x = { ...r, role: fixed ? 'admin' : roleVal(r.role), team: teamVal(r.team), salesPerf: r.salesPerf || '', extra: fixed ? [] : extraVal(r.perms), admin: fixed, fixedAdmin: fixed };
    x.perms = permsFor({ ...x, admin: fixed || x.role === 'admin' });
    return x;
  });
}

// Admin sets up someone before their first sign-in (e.g. a new salesperson), so role, team and
// PEAK Sales Performance are ready on day one. First sign-in then only fills the login times.
async function addUser(admin, { email, name, role, team }) {
  if (!can(admin, 'users')) throw bad('เฉพาะผู้ดูแลสิทธิ์', 403);
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@globish\.co\.th$/.test(e)) throw bad('ใส่อีเมล @globish.co.th');
  if ((await rows(true)).some((x) => x.email.toLowerCase() === e)) throw bad('มีผู้ใช้นี้อยู่แล้ว ตั้งค่าจากรายการได้เลย', 409);
  const r = ROLES.includes(role) ? role : 'sales';
  const t = TEAMS.includes(team) ? team : 'both';
  const now = hub.sheetDateTime();
  await hub.appendRows('Users', [{ email: e, name: String(name || '').trim().slice(0, 80) || e, role: session.isAdmin(e) ? 'admin' : r, firstLogin: '', lastLogin: '', updatedBy: admin.email, updatedAt: now, team: t }]);
  await hub.log('users', 'user_added', e, `${admin.email} → role=${r} team=${t}`);
  cache = null;
  return e;
}

// Display name used on requests ("salesName"): set to the person's PEAK Sales Performance item name.
async function setName(email, name) {
  const e = String(email || '').toLowerCase(), n = String(name || '').trim().slice(0, 80);
  if (!n) return;
  const row = (await rows(true)).find((x) => x.email.toLowerCase() === e);
  if (row && row.name !== n) { await hub.updateRow('Users', row._row, { name: n }); cache = null; }
}

// change = { role?, team?, extra?: [perm] }  (classification items per seller: lib/core/classrules.js)
async function setRole(admin, email, change) {
  if (!can(admin, 'users')) throw bad('เฉพาะผู้ดูแลสิทธิ์', 403);
  const patch = {};
  if (change.role !== undefined) {
    if (!ROLES.includes(change.role) && change.role !== PENDING) throw bad(`role ต้องเป็น ${ROLES.join(', ')}`);
    patch.role = change.role;
  }
  if (change.extra !== undefined) {
    if (!Array.isArray(change.extra) || change.extra.some((p) => !PERMS[p])) throw bad('สิทธิ์ไม่ถูกต้อง');
    patch.perms = [...new Set(change.extra)].join(',');
  }
  if (change.team !== undefined) {
    if (!TEAMS.includes(change.team)) throw bad('team ต้องเป็น b2b, b2c หรือ both');
    patch.team = change.team;
  }
  if (!Object.keys(patch).length) throw bad('ไม่มีอะไรให้เปลี่ยน');
  const e = String(email || '').toLowerCase();
  if (session.isAdmin(e) && (patch.role || patch.team || patch.perms !== undefined)) throw bad('ผู้ดูแลสิทธิ์หลัก (finance@ / chayut.j@) เป็น Admin เสมอ เปลี่ยนไม่ได้');
  if (e === admin.email && patch.role && patch.role !== 'admin') throw bad('เปลี่ยน role ของตัวเองไม่ได้ ให้ผู้ดูแลคนอื่นเปลี่ยน');
  const row = (await rows(true)).find((x) => x.email.toLowerCase() === e);
  if (!row) throw bad('ไม่พบผู้ใช้นี้ (ต้องเคยเข้าสู่ระบบก่อน)', 404);
  await hub.updateRow('Users', row._row, { ...patch, updatedBy: admin.email, updatedAt: hub.sheetDateTime() });
  await hub.log('users', 'access_changed', e, `${admin.email} → ${Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  cache = null;
}

module.exports = { docLinkFor, requireUser, roleOf, touch, list, setRole, addUser, setName, seesCatalog, catalogOp, can, visibility, ROLES, ROLE_LABEL, ROLE_PERMS, PERMS, TEAMS, PENDING };
