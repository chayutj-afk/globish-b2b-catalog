// /api/users  (admins only: finance@ / chayut.j@)
//   POST ?view=peak-hook&type=quotation|invoice → PEAK webhook (x-api-key = PEAK_WEBHOOK_KEY)
//   GET ?view=health → data health (admins + accounting); ?view=health-cron → daily Chat digest (Vercel cron)
//   GET   → everyone who has signed in, with their role
//   PATCH { email, role?: sales|lead|operation|op|collector|admin, extra?: [perm], team?: 'b2b' | 'b2c' | 'both', classItems?: { G014: code } } → change a user's access
//   PATCH { action: 'add_user', email, name, role, team, classItems? } → set someone up before their first sign-in
//   GET ?fresh=1 → re-read PEAK classification items now (new Sales Performance item made in PEAK)
//   PATCH { action: 'classes', group, mode: segment|seller|off, segments?: { B2B: item } } → how a PEAK classification group is picked
const { checkOrigin, sendError } = require('../lib/session');
const users = require('../lib/users');

// Classification groups from PEAK + how the app picks each one. Without the PEAK API the rules still show,
// with the items the rules name (and the old Sales Performance list in Lists!K for sellers).
async function classView(list) {
  const cr = require('../lib/classrules');
  const rules = await cr.load(list);
  let groups, live = true, error = '';
  try { groups = await cr.peakGroups(); }
  catch (e) {
    live = false; error = String(e.message).slice(0, 160);
    const perf = await require('../lib/hub').readSalesPerf().catch(() => []);
    groups = Object.keys(rules).map((code) => ({ code, name: code === 'G014' ? 'Sales Performance' : code, items: code === 'G014' ? perf : [...new Set([...Object.values(rules[code].segments), ...Object.values(rules[code].users)])].map((c) => ({ code: c, name: c })) }));
  }
  groups = groups.map((g) => ({ ...g, mode: (rules[g.code] || {}).mode || 'off', segments: (rules[g.code] || {}).segments || {} }));
  const types = await require('../lib/types').list();
  return { rules, groups, live, error, segments: types.map((t) => t.name), types };
}

// A salesperson's name on requests follows their PEAK Sales Performance item, e.g. "Siraprapa (Bee)".
async function nameFromPerf(email, items) {
  const code = items && items.G014;
  if (!code) return;
  const g = (await require('../lib/classrules').peakGroups().catch(() => [])).find((x) => x.code === 'G014');
  const it = g && g.items.find((i) => i.code === code);
  if (it) await users.setName(email, it.name);
  // Imported INVs that PEAK files under this code now belong to this seller.
  await require('../lib/peaksync').remapSeller(email, code).catch(() => {});
}

// Non-secret name of the database endpoint (Neon "ep-…"), so admins can see Production and Preview use different branches.
function dbEndpoint() {
  try { return new URL(process.env.DATABASE_URL || '').hostname.split('.')[0].replace(/-pooler$/, '') || ''; } catch (e) { return ''; }
}

async function dbAction(me, b) {
  const hub = require('../lib/hub');
  const deny = (m) => { throw Object.assign(new Error(m), { status: 403 }); };
  if (b.action === 'db_pull_config') {
    if (!users.can(me, 'users') && !users.can(me, 'approve')) deny('เฉพาะผู้ดูแลหรือฝ่ายบัญชี');
    const out = await hub.pg().pullConfig();
    await hub.log('catalog', 'config_pull', '', `${me.email} · ${Object.entries(out).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    return { pulled: out };
  }
  if (!users.can(me, 'users')) deny('เฉพาะผู้ดูแลสิทธิ์');
  const db = require('../lib/db');
  if (b.action === 'db_status') {
    const counts = (await db.query(`SELECT tab, COUNT(*)::int AS n, MAX(row)::int AS last FROM hub_rows GROUP BY tab ORDER BY tab`)).rows;
    const ranges = (await db.query(`SELECT range, jsonb_array_length(vals)::int AS n, updated_at FROM hub_ranges ORDER BY range`)).rows;
    return { mode: hub.pgMode() ? 'pg' : 'sheet', endpoint: dbEndpoint(), counts, ranges, dirty: await hub.pg().dirtyTabs() };
  }
  if (b.action === 'db_resync') {
    const out = b.tab ? { [b.tab]: await hub.pg().resyncTab(String(b.tab)) } : await hub.pg().resyncDirty();
    await hub.log('catalog', 'sheet_resync', String(b.tab || 'dirty'), `${me.email} · ${JSON.stringify(out).slice(0, 300)}`);
    return { resynced: out };
  }
  if (b.action === 'db_import') {
    // The one-time move. Only the owners in OWNER_EMAILS, and never over data unless force is sent.
    const owners = String(process.env.OWNER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    if (!owners.includes(String(me.email).toLowerCase())) deny('เฉพาะเจ้าของระบบ (OWNER_EMAILS)');
    const out = await hub.pg().importAll({ force: !!b.force });
    return { imported: out };
  }
  if (b.action === 'db_peak_ref') {
    // Read-only check that PEAK filters QTs by reference (the duplicate-QT guard relies on it). Owners only.
    const owners = String(process.env.OWNER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    if (!owners.includes(String(me.email).toLowerCase())) deny('เฉพาะเจ้าของระบบ (OWNER_EMAILS)');
    const ref = String(b.ref || '').trim().slice(0, 40);
    if (!/^REQ-[0-9A-Z-]+$/i.test(ref)) throw Object.assign(new Error('เลขคำขอไม่ถูกต้อง'), { status: 400 });
    return { probe: await require('../lib/peak').probeQuotationReference(ref) };
  }
  // B2B deal type (REQ v3). Owners only: the PEAK pull reads real PEAK (read-only) and writes PeakHistory; the
  // recompute rewrites deal types on Invoices (dryRun unless dryRun: false is sent).
  if (b.action === 'db_history_coverage') return { coverage: await require('../lib/peakhistory').coverage() };
  if (b.action === 'db_peak_history' || b.action === 'db_dealtype_recompute') {
    const owners = String(process.env.OWNER_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
    if (!owners.includes(String(me.email).toLowerCase())) deny('เฉพาะเจ้าของระบบ (OWNER_EMAILS)');
    const day = (v) => String(v || '').trim().slice(0, 10);
    if (b.action === 'db_peak_history') {
      const out = await require('../lib/peakhistory').pull(day(b.from), day(b.to), { dryRun: b.dryRun === true, maxCalls: b.maxCalls ?? undefined });
      return { history: out };
    }
    const dealtype = require('../lib/dealtype');
    const from = dealtype.dayMs(day(b.from) || '2026-07-01'), to = dealtype.dayMs(day(b.to) || '2026-12-31');
    if (from === null || to === null || from > to) throw Object.assign(new Error('ช่วงวันที่ไม่ถูกต้อง'), { status: 400 });
    const dryRun = b.dryRun !== false;
    const out = await dealtype.refresh({ range: { from, to }, dryRun });
    if (!dryRun) await hub.log('dealtype', 'recompute', `${day(b.from)}..${day(b.to)}`, `${me.email} · ${out.changed} rows`);
    const left = (await hub.readTable('Invoices')).filter((r) => { const ms = dealtype.dayMs(r.issueDate); return r.ivNo && dealtype.applies(r.segment) && ms !== null && ms >= from && ms <= to && !r.dealTypeBasis; }).length;
    return { recompute: { dryRun, changed: out.changed, typeChanged: out.typeChanged, changes: out.changes.slice(0, 500), withoutComputed: dryRun ? undefined : left } };
  }
  throw Object.assign(new Error('คำสั่งไม่ถูกต้อง'), { status: 400 });
}

module.exports = (req, res) => require('../lib/hub').scope(req, () => inner(req, res));
async function inner(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const view = new URL(req.url, 'http://x').searchParams.get('view');
    // Daily data-health digest to Google Chat (Vercel cron, see vercel.json). Vercel sends
    // "Authorization: Bearer $CRON_SECRET" when CRON_SECRET is set on the project.
    if (view === 'health-cron') {
      const secret = process.env.CRON_SECRET;
      if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ ok: false });
      const health = require('../lib/health');
      // Database mode: refresh accounting's lookup tabs from the sheet and repair the sheet copy once a day.
      const hubm = require('../lib/hub');
      if (hubm.pgMode()) {
        await hubm.pg().pullConfig().catch((e) => hubm.log('hub', 'config_pull_failed', '', e.message));
        await hubm.pg().resyncDirty().catch((e) => hubm.log('hub', 'resync_failed', '', e.message));
      }
      const h = await health.collect();
      const text = health.digest(h);
      const sent = text ? await require('../lib/notify').send(text, { room: 'finance' }) : { ok: true, skipped: 'all ok' };
      return res.status(200).json({ ok: true, bad: h.bad, warn: h.warn, sent });
    }
    // PEAK webhook (no login; checked by its x-api-key header). See lib/peakhook.js.
    if (view === 'peak-hook') return await require('../lib/peakhook').handle(req, res);
    const me = await users.requireUser(req);

    if (view === 'health') {
      if (!users.can(me, 'users') && !users.can(me, 'approve')) return res.status(403).json({ ok: false, error: 'เฉพาะผู้ดูแลหรือฝ่ายบัญชี' });
      return res.status(200).json({ ok: true, dbMode: require('../lib/hub').pgMode() ? 'pg' : 'sheet', dbShadow: require('../lib/hub').pgMode() && require('../lib/hub').pg().shadowOn(), ...(await require('../lib/health').collectCached(!!new URL(req.url, 'http://x').searchParams.get('fresh'))) });
    }
    // Database (Neon): accounting pulls the lookup tabs they edit in the sheet; admins see status, repair the sheet copy,
    // and owners run the one-time move from the sheet.
    if (req.method === 'PATCH' && /^db_/.test(String((req.body || {}).action || ''))) {
      checkOrigin(req);
      return res.status(200).json({ ok: true, ...(await dbAction(me, req.body || {})) });
    }
    if (!users.can(me, 'users')) return res.status(403).json({ ok: false, error: 'เฉพาะผู้ดูแลสิทธิ์' });
    if (req.method === 'GET') {
      if (new URL(req.url, 'http://x').searchParams.get('fresh')) require('../lib/classrules').resetCache();
      const list = await users.list();
      const classes = await classView(list);
      for (const u of list) u.classItems = Object.fromEntries(Object.entries(classes.rules).filter(([, r]) => r.mode === 'seller').map(([g, r]) => [g, r.users[u.email.toLowerCase()] || '']));
      return res.status(200).json({ ok: true, users: list, classes: { live: classes.live, error: classes.error, groups: classes.groups, segments: classes.segments, types: classes.types }, chat: require('../lib/notify').configured(), chatFinance: require('../lib/notify').configured('finance'), roles: users.ROLES.map((r) => ({ id: r, label: users.ROLE_LABEL[r], perms: users.ROLE_PERMS[r] })), perms: users.PERMS });
    }
    if (req.method === 'PATCH') {
      checkOrigin(req);
      const b = req.body || {};
      if (b.action === 'test_chat') {
        const n = require('../lib/notify');
        const r = await n.send(`✅ ทดสอบการแจ้งเตือนจาก Globish Sales Desk โดย ${me.name || me.email} · ${await n.at(me.email, me.name)}`);
        // The finance room gets its own test line only when it has its own webhook.
        const f = n.configured('finance') === 'ok' ? await n.send(`✅ ทดสอบห้อง Finance (ผู้ใช้ใหม่รอเปิดสิทธิ์ + ปัญหาระบบ) โดย ${me.name || me.email}`, { room: 'finance' }) : null;
        return res.status(200).json({ ok: true, chat: r, finance: f });
      }
      if (b.action === 'test_peak') {
        const r = await require('../lib/peak').testConnection(String(b.taxId || '').replace(/\D/g, '').slice(0, 13));
        await require('../lib/hub').log('catalog', 'peak_test', '', `${me.email} · ${r.ok ? 'ok' : r.error}`).catch(() => {});
        return res.status(200).json({ ok: true, peak: r });
      }
      if (b.action === 'type') {
        await require('../lib/types').save(String(b.code || ''), { vat: b.vat, kinds: b.kinds, opp: b.opp, svcGroups: b.svcGroups }, me.email);
        return res.status(200).json({ ok: true });
      }
      if (b.action === 'classes') {
        await require('../lib/classrules').saveGroup(String(b.group || ''), { mode: b.mode, segments: b.segments }, await users.list(), me.email);
        return res.status(200).json({ ok: true });
      }
      if (b.action === 'add_user') {
        const email = await users.addUser(me, b);
        if (b.classItems && typeof b.classItems === 'object') { await require('../lib/classrules').saveUser(email, b.classItems, await users.list(), me.email); await nameFromPerf(email, b.classItems); }
        return res.status(200).json({ ok: true, email });
      }
      if (b.classItems && typeof b.classItems === 'object') {
        await require('../lib/classrules').saveUser(String(b.email || '').toLowerCase(), b.classItems, await users.list(), me.email);
        await nameFromPerf(b.email, b.classItems);
      }
      const access = { role: b.role, team: b.team, extra: b.extra };
      if (Object.values(access).some((v) => v !== undefined)) await users.setRole(me, b.email, access);
      return res.status(200).json({ ok: true });
    }
    res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (e) {
    sendError(res, e);
  }
};
