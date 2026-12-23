// UI wording and dialogs after the v3 deal type change: a value the PEAK rule has not computed is never shown as computed,
// typed text survives a failed send, and hints do not promise what a switched-off PEAK link cannot do. Made-up data.
const test = require('node:test'), assert = require('node:assert'), fs = require('node:fs'), path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const line = (src, start) => { const m = src.split('\n').find((l) => l.startsWith(start)); assert.ok(m, start); return m; };
const fn = (src, start) => { const i = src.indexOf(start); assert.ok(i >= 0, start); return src.slice(i, src.indexOf('\n}\n', i) + 2); };

function arPage() {
  const h = read('ar.html');
  const code = ['const dealLabel', 'const DEAL_SEGS', 'const dealOf', 'const dealPending', 'const BASIS', 'const FALLBACK', 'const fallbacks', 'const taxFix', 'const TAXFIX'].map((s) => line(h, s)).join('\n') + '\n' + fn(h, 'function dealBox(');
  return new Function('esc', code + '\nreturn { dealBox, dealPending };')((v) => String(v ?? ''));
}
const kv = (k, v) => (v ? `${k}=${v};` : '');

test('AR: an old value with no basis is marked as not computed', () => {
  const { dealBox, dealPending } = arPage();
  const r = { segment: 'B2B', dealType: 'New Logo' };
  assert.strictEqual(dealPending(r), true);
  assert.match(dealBox(r, kv), /ยังไม่ได้คำนวณ/);
  assert.doesNotMatch(dealBox(r, kv), /\(คำนวณจาก PEAK/);
  assert.match(line(read('ar.html'), '    return `<tr class="r$'), /dealPending\(r\)/);
});
test('AR: a computed value reads as before, B2C and empty rows stay quiet', () => {
  const { dealBox, dealPending } = arPage();
  const r = { segment: 'B2S', dealType: 'Recurring/Expansion', dealTypeBasis: 'within-2y', priorIvNo: 'IV-1', priorIssueDate: '14/03/2025' };
  assert.strictEqual(dealPending(r), false);
  assert.match(dealBox(r, kv), /\(คำนวณจาก PEAK · อ่านอย่างเดียว\)/);
  assert.doesNotMatch(dealBox(r, kv), /ยังไม่ได้คำนวณ/);
  assert.strictEqual(dealBox({ segment: 'B2C', dealType: 'New Logo' }, kv), '');
  assert.strictEqual(dealPending({ segment: 'B2B', dealType: 'Others' }), false);
});
test('"No earlier INV" is about the history the app holds, not all of PEAK', () => {
  for (const f of ['ar.html', 'request.html']) {
    const l = line(read(f), f === 'ar.html' ? 'const BASIS' : 'const DEAL_WHY');
    assert.match(l, /'new-taxid': (\(\) => )?'ไม่พบ INV[^']*ประวัติที่ระบบมี'/, f);
  }
});
test('QT form: the preview note is on the page, not in a tooltip', () => {
  const f = fn(read('request.html'), 'async function dealPreview(');
  assert.match(f, /<span class="why">ค่าเบื้องต้น/);
  assert.doesNotMatch(f, /view\.title/);
});
test('Ask for an edit: short text keeps the box open, a failed send keeps the text', async () => {
  const h = read('request.html');
  assert.match(fn(h, 'function ask('), /if \(!check \|\| check\(\)\) done\(true\)/);
  const boxes = [], posts = [], errors = []; let value = 'แก้', failOnce = true;
  const fieldError = (id, m) => errors.push(m); fieldError.clear = () => {};
  const answers = [ // edit box → failure box → edit box again
    (o) => { assert.strictEqual(o.check(), false); value = 'แก้ชื่อบริษัท <A>'; return o.check(); },
    () => true,
    (o) => { value = 'แก้ชื่อบริษัท <A>'; return o.check(); },
  ];
  const ask = async (o) => { boxes.push(o); return answers[boxes.length - 1](o); };
  const api = async (u, o) => { if (failOnce) { failOnce = false; throw new Error('เน็ตหลุด'); } posts.push(JSON.parse(o.body)); };
  const done = [];
  const askEdit = new Function('ask', 'api', '$', 'fieldError', 'done', `const REQS=[],IVS=[],pendEdit=()=>null,esc=(v)=>String(v).replace(/</g,'&lt;').replace(/>/g,'&gt;'),withLoading=(t,f)=>f(),loadAll=async()=>{},alertMsg=(m)=>done.push(m);${fn(h, 'async function askEdit(')};return askEdit;`)(ask, api, () => ({ get value() { return value; } }), fieldError, done);
  await askEdit('INV', 'IV-1', 'IVR-1');
  assert.strictEqual(errors.length, 1);
  assert.match(boxes[2].html, /แก้ชื่อบริษัท &lt;A&gt;<\/textarea>/);
  assert.strictEqual(posts.length, 1); assert.strictEqual(posts[0].detail, 'แก้ชื่อบริษัท <A>'); assert.strictEqual(done.length, 1);
});
test('Pending QT hint promises a Draft right away only when PEAK is on', () => {
  const h = read('request.html');
  assert.doesNotMatch(h.match(/<p class="hint" id="pend-hint-qt">.*<\/p>/)[0], /ทันที/);
  assert.match(h.match(/\$\('pend-hint-qt'\)\.innerHTML = .*/)[0], /ทันที/);
});
test('Home: a hidden line of the health box is really hidden', () => assert.match(read('home.html'), /\.health \.hh\[hidden\]\{display:none\}/));

// The name filled in from PEAK for one tax ID must never go out with another tax ID.
function forms(hits) {
  const h = read('request.html'), els = {};
  const $ = (id) => (els[id] ||= { value: '', textContent: '', innerHTML: '', className: '', hidden: false, disabled: false, focus() {} });
  const waits = [], fetch = (u) => new Promise((r) => { const tax = /taxId=(\d+)/.exec(u)[1]; waits.push(() => r({ ok: true, json: async () => ({ matches: hits[tax] || [] }) })); });
  const code = ['const AUTO =', 'const autoFill', 'const autoDrop', 'let lookupSeq', 'let rtSeq'].map((l) => line(h, l)).join('\n') + '\n' + ['async function onTaxInput(', 'function onBranchPick(', 'async function rtTax('].map((f) => fn(h, f)).join('\n');
  const f = new Function('$', 'fetch', 'dealPreview', 'showNewC', 'taxHintEl', 'esc', code + '\nreturn { onTaxInput, rtTax };')($, fetch, () => {}, () => {}, () => {}, String);
  const set = async (run, id, v) => { $(id).value = v; const p = run(); waits.splice(0).forEach((w) => w()); await p; };
  return { $, waits, f, qt: (v) => set(() => f.onTaxInput('q'), 'q-tax', v), rt: (v) => set(() => f.rtTax(), 'r-tax', v) };
}
const A = '0105555555554', B = '0105512345679', PEAK = { [A]: [{ code: 'C1', name: 'Demo A', branch: '00001' }] };

test('QT form: the company name from PEAK goes when the tax ID changes, a typed name stays', async () => {
  const x = forms(PEAK);
  await x.qt(A); assert.deepStrictEqual([x.$('q-company').value, x.$('q-client').value], ['Demo A', 'C1']);
  await x.qt(B); assert.deepStrictEqual([x.$('q-company').value, x.$('q-client').value], ['', '']);
  x.$('q-company').value = 'Typed Co'; await x.qt('0105566666663'); assert.strictEqual(x.$('q-company').value, 'Typed Co');
});
test('QT form: no old customer code while the new tax ID is looked up, and a late answer is dropped', async () => {
  const x = forms(PEAK);
  await x.qt(A);
  x.$('q-tax').value = B; const p = x.f.onTaxInput('q'); assert.strictEqual(x.$('q-client').value, ''); x.waits.splice(0).forEach((w) => w()); await p;
  x.$('q-tax').value = A; const late = x.f.onTaxInput('q'); x.$('q-tax').value = A.slice(0, 12); await x.f.onTaxInput('q');
  x.waits.splice(0).forEach((w) => w()); await late;
  assert.deepStrictEqual([x.$('q-company').value, x.$('q-client').value], ['', '']);
});
test('Receipt form: name and branch from PEAK go when the tax ID changes, a typed name stays', async () => {
  const x = forms(PEAK);
  await x.rt(A); assert.deepStrictEqual([x.$('r-name').value, x.$('r-branch').value], ['Demo A', '00001']);
  await x.rt(B); assert.deepStrictEqual([x.$('r-name').value, x.$('r-branch').value], ['', '']);
  x.$('r-name').value = 'Typed Co'; await x.rt(A); assert.strictEqual(x.$('r-name').value, 'Typed Co');
});
