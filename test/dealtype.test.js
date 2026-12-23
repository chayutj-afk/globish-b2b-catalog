// lib/dealtype.js + lib/peakhistory.js (REQ-B2B-Revenue-DealType v3, S1–S7) against the mock hub and a fake PEAK.
// The fixture (test/fixtures/dealtype-v3.json) is the one handed to the Data Engineer for an independent re-run.
const test = require('node:test');
const assert = require('node:assert');
const r2 = (n) => Math.round(n * 100) / 100;
const os = require('os'), path = require('path'), fs = require('fs');
process.env.HUB_MODE = 'mock';
process.env.HUB_MOCK_FILE = path.join(os.tmpdir(), `dealtype-${process.pid}.json`);
fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
delete process.env.DEALTYPE_SEGMENTS; delete process.env.DEALTYPE_LOCK_BEFORE;
const hub = require('../lib/hub');
const peak = require('../lib/peak');
const dt = require('../lib/dealtype');
const ph = require('../lib/peakhistory');
const shape = require('./peakshape');
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dealtype-v3.json'), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));
const H2 = { from: Date.UTC(2026, 6, 1), to: Date.UTC(2026, 11, 31) };

async function seedFixture() {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  await hub.appendRows('PeakHistory', clone(FIX.history));
  await hub.appendRows('Invoices', clone(FIX.invoices));
}
const byNo = async () => new Map((await hub.readTable('Invoices')).map((r) => [r.ivNo, r]));

test('two years back = the same calendar day; 29/02 → 01/03', () => {
  assert.equal(dt.fmt(dt.twoYearsBefore(dt.dayMs('15/09/2026'))), '15/09/2024');
  assert.equal(dt.fmt(dt.twoYearsBefore(dt.dayMs('29/02/2028'))), '01/03/2026');
  assert.equal(dt.dayMs('31/02/2026'), null);
  assert.equal(dt.fmt(dt.dayMs('5/1/2569')), '05/01/2026');
  assert.equal(dt.fmt(dt.dayMs('20260105')), '05/01/2026');
});

test('old values still read: Retention → Recurring/Expansion, Others → none', () => {
  assert.equal(dt.label('Retention'), 'Recurring/Expansion');
  assert.equal(dt.label('Recurring/Expansion'), 'Recurring/Expansion');
  assert.equal(dt.label('New Logo'), 'New Logo');
  assert.equal(dt.label('Others'), '');
});

test('fixture: S6 recompute over H2/2026 gives exactly the expected fields (3 rules, void, full credit, blank tax ID, deal keys)', async () => {
  await seedFixture();
  const out = await dt.refresh({ range: H2 });
  assert.ok(out.changed > 0);
  const rows = await byNo();
  for (const [iv, want] of Object.entries(FIX.expected)) {
    const r = rows.get(iv);
    for (const k of dt.FIELDS) assert.equal(String(r[k] ?? ''), String(want[k] ?? ''), `${iv}.${k}`);
    if (want.creditedPreVat !== undefined) assert.equal(Number(r.creditedPreVat || 0), want.creditedPreVat, `${iv}.creditedPreVat`);
  }
  // B2C stays as it was.
  for (const [iv, want] of Object.entries(FIX.untouched)) for (const k of [...dt.FIELDS, 'dealTypeAt', 'dealTypeManual']) assert.equal(rows.get(iv)[k] || '', want[k] || '', `${iv}.${k}`);
  // The value typed before v3 is kept once.
  assert.equal(rows.get('IV-A1').dealTypeManual, 'Retention');
  assert.equal(rows.get('IV-B1').dealTypeManual, 'New Logo');
  assert.equal(rows.get('IV-D1').dealTypeManual || '', '');
  // Idempotent.
  assert.equal((await dt.refresh({ range: H2 })).changed, 0);
  // S6 acceptance: no B2B / B2S H2 row without a computed deal type.
  const inH2 = (r) => { const ms = dt.dayMs(r.issueDate); return ms >= H2.from && ms <= H2.to; };
  assert.equal((await hub.readTable('Invoices')).filter((r) => ['B2B', 'B2S'].includes(r.segment) && inH2(r) && !r.dealTypeBasis).length, 0);
  // Outside the range: history only, not recomputed.
  for (const iv of FIX.outsideRange) assert.equal(rows.get(iv).dealTypeBasis || '', '', iv);
});

test('dry run writes nothing', async () => {
  await seedFixture();
  const out = await dt.refresh({ range: H2, dryRun: true });
  assert.ok(out.changed > 0);
  assert.equal((await hub.readTable('Invoices')).filter((r) => r.dealTypeBasis).length, 0);
});

test('a void in PEAK after the fact moves a computed later deal back to New Logo', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  // IV-B0 (PEAK history) is voided: IV-B1 no longer has an earlier qualifying INV.
  const h = (await hub.readTable('PeakHistory')).find((x) => x.peakIvId === 'pB0');
  await hub.updateRow('PeakHistory', h._row, { status: 'Voided' });
  await dt.after('void');
  const b1 = (await byNo()).get('IV-B1');
  assert.equal(b1.dealType, 'New Logo'); assert.equal(b1.dealTypeBasis, 'new-taxid'); assert.equal(b1.priorIvNo, '');
});

test('a full credit note on the earlier INV turns the next deal into New Logo; uncomputed rows are not touched automatically', async () => {
  await seedFixture();
  await dt.refresh({ include: ['pG1'] });
  let rows = await byNo();
  assert.equal(rows.get('IV-G1').dealType, 'Recurring/Expansion');
  assert.equal(rows.get('IV-B1').dealTypeBasis || '', ''); // not included, never computed → left for S6
  await hub.appendRows('PeakHistory', [{ kind: 'CN', peakIvId: 'pG0', ivNo: 'IV-G0', issueDate: '10/12/2025', preVat: 6000, status: 'Approved', peakCnId: 'cG0b', cnNo: 'CN-G0B' }]);
  await dt.after('history_pull');
  rows = await byNo();
  assert.equal(rows.get('IV-G1').dealType, 'New Logo');
  assert.equal(rows.get('IV-G1').dealTypeBasis, 'new-taxid');
});

test('B2B and B2S by default; B2C and the other groups are never computed, not even an INV just approved', async () => {
  for (const s of ['B2B', 'B2S', 'b2s ']) assert.equal(dt.applies(s), true, s);
  for (const s of ['B2C', 'B2E', 'MaoMao', 'Others', '', undefined]) assert.equal(dt.applies(s), false, String(s));
  await seedFixture();
  await dt.after('approve', ['pZ2']); await dt.after('approve', ['pS1']);
  let rows = await byNo();
  assert.equal(rows.get('IV-Z2').dealTypeBasis || '', ''); assert.equal(rows.get('IV-Z2').dealType || '', '');
  assert.equal(rows.get('IV-S1').dealType, 'Recurring/Expansion'); assert.equal(rows.get('IV-S1').priorIvNo, 'IV-S0');
  // B2S follows later credit notes as B2B does.
  await hub.appendRows('PeakHistory', [{ kind: 'CN', peakIvId: 'pS0', ivNo: 'IV-S0', issueDate: '01/12/2026', preVat: 9000, status: 'Approved', peakCnId: 'cS0', cnNo: 'CN-S0' }]);
  await dt.after('history_pull');
  rows = await byNo();
  assert.equal(rows.get('IV-S1').dealType, 'New Logo'); assert.equal(rows.get('IV-S1').dealTypeBasis, 'new-taxid');
  // The export names the group on every line and holds no B2C.
  await dt.refresh({ range: H2 });
  const nov = dt.monthly(await dt.inputs(hub), '2026-11');
  assert.deepEqual(nov.segments, ['B2B', 'B2S']);
  assert.deepEqual(nov.rows.map((r) => [r.ivNo, r.segment]), [['IV-S1', 'B2S'], ['IV-S2', 'B2S']]);
});

test('a closed month is recomputed by default: a later full credit note on the old INV moves its KPI, the total stays', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  const before = dt.monthly(await dt.inputs(hub), '2026-09').totals;
  await hub.appendRows('PeakHistory', [{ kind: 'CN', peakIvId: 'pB0', ivNo: 'IV-B0', issueDate: '15/12/2026', preVat: 9999999, status: 'Approved', peakCnId: 'cB0', cnNo: 'CN-B0' }]);
  await dt.after('history_pull');
  const b1 = (await byNo()).get('IV-B1'), after = dt.monthly(await dt.inputs(hub), '2026-09').totals;
  assert.equal(b1.issueDate.slice(3), '09/2026'); assert.equal(b1.dealType, 'New Logo');
  assert.equal(after.newLogo, r2(before.newLogo + Number(b1.preVat)));
  assert.equal(after.recurringExpansion, r2(before.recurringExpansion - Number(b1.preVat)));
  assert.equal(after.net, before.net);
});

// ---- change log (DealTypeLog)
const logRows = () => hub.readTable('DealTypeLog');
const exported = async (m) => dt.monthly(await dt.exportInputs(hub), m);
const cnB0 = FIX.changeCase.addHistory;
// The clock of the log (Bangkok time) for one step.
async function at(when, fn) { const orig = hub.sheetDateTime; hub.sheetDateTime = () => when; try { return await fn(); } finally { hub.sheetDateTime = orig; } }

test('change log: a full CN on an old INV flips an INV of a closed month Recurring/Expansion → New Logo, moves that KPI, and is logged once', async () => {
  await seedFixture();
  await at('30/09/2026 18:00', () => dt.refresh({ range: H2 }));
  const before = await exported('2026-09'), n0 = (await logRows()).length;
  assert.deepEqual(before.typeChanges, []);
  assert.deepEqual(before.totals.movedAfterMonthEnd, { lines: 0, newLogo: 0, recurringExpansion: 0, firstCompute: 0 });
  await hub.appendRows('PeakHistory', [cnB0]);
  await at('16/12/2026 09:30', () => dt.after('history_pull', ['cB0']));
  const added = (await logRows()).slice(n0);
  assert.equal(added.length, 1);
  const { _row, ...entry } = added[0];
  assert.deepEqual(entry, { dealTypeChangedAt: '16/12/2026 09:30', ivNo: 'IV-B1', peakIvId: 'pB1', issueDate: '15/09/2026', segment: 'B2B', previousDealType: 'Recurring/Expansion', dealType: 'New Logo',
    previousBasis: 'within-2y', dealTypeBasis: 'new-taxid', previousPriorIvNo: 'IV-B0', priorIvNo: '', reason: 'cn:cB0', trigger: 'history_pull' });
  assert.deepEqual(entry, { ...FIX.changeCase.expectedLog, dealTypeChangedAt: '16/12/2026 09:30', trigger: 'history_pull' });
  const h2 = { newLogo: 0, recurringExpansion: 0 };
  for (const m of ['07', '08', '09', '10', '11', '12']) { const t = (await exported('2026-' + m)).totals; h2.newLogo += t.newLogo; h2.recurringExpansion += t.recurringExpansion; }
  assert.deepEqual(h2, FIX.changeCase.expectedKpiH2);
  const now = await exported('2026-09');
  assert.deepEqual({ newLogo: now.totals.newLogo, recurringExpansion: now.totals.recurringExpansion }, FIX.changeCase['expectedKpi2026-09']);
  assert.equal(now.totals.newLogo, before.totals.newLogo + 30000); assert.equal(now.totals.recurringExpansion, before.totals.recurringExpansion - 30000); assert.equal(now.totals.net, before.totals.net);
  assert.deepEqual(now.totals.movedAfterMonthEnd, { lines: 1, newLogo: 30000, recurringExpansion: -30000, firstCompute: 0 });
  assert.equal(now.typeChanges.length, 1);
  const { changes, ...c } = now.typeChanges[0];
  assert.deepEqual([c.ivNo, c.issueDate, c.amount, c.dealTypeBefore, c.dealType, c.firstCompute, c.countsInKPI], ['IV-B1', '15/09/2026', 30000, 'Recurring/Expansion', 'New Logo', false, true]);
  assert.deepEqual(changes, [{ previousDealType: 'Recurring/Expansion', dealType: 'New Logo', dealTypeChangedAt: '16/12/2026 09:30', reason: 'cn:cB0', trigger: 'history_pull', previousPriorIvNo: 'IV-B0', priorIvNo: '' }]);
  const line = now.rows.find((r) => r.line === 'INV' && r.ivNo === 'IV-B1');
  assert.deepEqual([line.previousDealType, line.dealTypeChangedAt, line.dealTypeChangeReason, line.changedAfterMonthEnd], ['Recurring/Expansion', '16/12/2026 09:30', 'cn:cB0', true]);
  // Again, both ways: nothing changes, nothing is logged.
  for (const run of [() => dt.after('history_pull'), () => dt.after('void'), () => dt.refresh({ range: H2 })]) assert.equal((await at('17/12/2026 10:00', run)).changed, 0);
  assert.equal((await logRows()).length, n0 + 1);
  assert.deepEqual((await exported('2026-09')).typeChanges, now.typeChanges);
});

test('change log: void, then a voided CN (moved back): each change has its reason; moved back = listed, KPI not moved', async () => {
  await seedFixture();
  await at('30/09/2026 18:00', () => dt.refresh({ range: H2 }));
  const n0 = (await logRows()).length;
  const h = (await hub.readTable('PeakHistory')).find((x) => x.peakIvId === 'pB0');
  await hub.updateRow('PeakHistory', h._row, { status: 'Voided' });
  await at('01/10/2026 00:05', () => dt.after('void'));
  assert.deepEqual((await logRows()).slice(n0).map((c) => [c.ivNo, c.reason, c.trigger]), [['IV-B1', 'void:pB0', 'void']]);
  assert.equal((await exported('2026-09')).typeChanges.length, 1, 'the first minutes of the next month are after month end');
  // The INV is back in PEAK with a CN, and the CN is then voided.
  await hub.updateRow('PeakHistory', h._row, { status: 'Approved' });
  await at('02/10/2026 09:00', () => dt.after('history_pull'));
  await hub.appendRows('PeakHistory', [cnB0]);
  await at('03/10/2026 09:00', () => dt.after('history_pull'));
  const cn = (await hub.readTable('PeakHistory')).find((x) => x.peakCnId === 'cB0');
  await hub.updateRow('PeakHistory', cn._row, { status: 'Voided' });
  await at('04/10/2026 09:00', () => dt.after('history_pull'));
  assert.deepEqual((await logRows()).slice(n0).map((c) => [c.dealType, c.reason]), [['New Logo', 'void:pB0'], ['Recurring/Expansion', 'prior-added:pB0'], ['New Logo', 'cn:cB0'], ['Recurring/Expansion', 'cn-void:cB0']]);
  const sep = await exported('2026-09');
  assert.equal(sep.typeChanges[0].changes.length, 4); assert.equal(sep.typeChanges[0].dealTypeBefore, sep.typeChanges[0].dealType);
  assert.equal(sep.totals.movedAfterMonthEnd.lines, 0);
});

test('change log: a change inside its own month is logged but not listed; the first compute is marked and never hides a later change', async () => {
  await seedFixture();
  await at('20/09/2026 10:00', () => dt.refresh({ include: ['pB1'] }));
  let log = await logRows();
  assert.deepEqual(log.map((c) => [c.ivNo, c.previousDealType, c.dealType, c.reason]), [['IV-B1', 'New Logo', 'Recurring/Expansion', 'first-compute']]);
  assert.deepEqual((await exported('2026-09')).typeChanges, []);
  assert.equal((await exported('2026-09')).rows.find((r) => r.ivNo === 'IV-B1').changedAfterMonthEnd, false);
  // Go-live after the month closed: first compute in December, then the CN.
  await seedFixture();
  await at('20/12/2026 10:00', () => dt.refresh({ range: H2 }));
  let sep = await exported('2026-09');
  assert.deepEqual(sep.typeChanges.map((c) => [c.ivNo, c.firstCompute]), [['IV-B1', true], ['IV-C1', true]]);
  assert.deepEqual(sep.totals.movedAfterMonthEnd, { lines: 0, newLogo: 0, recurringExpansion: 0, firstCompute: 2 });
  await hub.appendRows('PeakHistory', [cnB0]);
  await at('21/12/2026 10:00', () => dt.after('history_pull'));
  sep = await exported('2026-09');
  assert.deepEqual(sep.typeChanges.map((c) => [c.ivNo, c.firstCompute, c.dealTypeBefore, c.dealType, c.changes.length]), [['IV-B1', false, 'Recurring/Expansion', 'New Logo', 2], ['IV-C1', true, 'Retention', 'New Logo', 1]]);
  assert.deepEqual(sep.totals.movedAfterMonthEnd, { lines: 1, newLogo: 30000, recurringExpansion: -30000, firstCompute: 2 });
  // The rename Retention → Recurring/Expansion and a first type on a blank row are not changes.
  log = await logRows();
  for (const r of FIX.invoices) {
    const want = FIX.expected[r.ivNo], n = log.filter((c) => c.ivNo === r.ivNo && c.reason === 'first-compute').length;
    if (want) assert.equal(n, r.dealType && (dt.label(r.dealType) || r.dealType) !== want.dealType ? 1 : 0, `${r.ivNo} ${r.dealType || '-'} → ${want.dealType}`);
  }
  assert.ok(!log.some((c) => /^IV-Z/.test(c.ivNo)), 'B2C never');
});

test('change log: a dry run writes none; if the log cannot be written no type moves; a failed row update is retried without a second entry', async () => {
  await seedFixture();
  await at('30/09/2026 18:00', () => dt.refresh({ range: H2 }));
  await hub.appendRows('PeakHistory', [cnB0]);
  const n0 = (await logRows()).length;
  const dry = await dt.refresh({ range: H2, dryRun: true });
  assert.equal(dry.typeChanged, 1); assert.equal(dry.changes.find((c) => c.ivNo === 'IV-B1').reason, 'cn:cB0');
  assert.equal((await logRows()).length, n0);
  const orig = { append: hub.appendRows, update: hub.updateRow };
  try {
    hub.appendRows = async (t, r) => { if (t === 'DealTypeLog') throw new Error('log down'); return orig.append(t, r); };
    assert.equal(await dt.after('history_pull'), null);
    assert.equal((await byNo()).get('IV-B1').dealType, 'Recurring/Expansion');
    hub.appendRows = orig.append;
    hub.updateRow = async (t, ...a) => { if (t === 'Invoices') throw new Error('row down'); return orig.update(t, ...a); };
    await at('16/12/2026 09:00', () => dt.after('history_pull'));
    assert.equal((await byNo()).get('IV-B1').dealType, 'Recurring/Expansion');
    assert.deepEqual((await exported('2026-09')).typeChanges, [], 'the row did not move: not reported as changed');
  } finally { Object.assign(hub, { appendRows: orig.append, updateRow: orig.update }); }
  await at('16/12/2026 10:00', () => dt.after('history_pull'));
  const log = (await logRows()).slice(n0);
  assert.deepEqual(log.map((c) => [c.ivNo, c.dealTypeChangedAt, c.reason]), [['IV-B1', '16/12/2026 10:00', 'cn:cB0']]);
  assert.equal((await byNo()).get('IV-B1').dealTypeAt, '16/12/2026 10:00');
});

test('change log: a run tried again within the same minute adds no second entry, whatever failed the first time', async () => {
  const orig = { update: hub.updateRow }, min = '16/12/2026 09:00';
  for (const down of ['the row', 'nothing']) {
    await seedFixture();
    await at(min, () => dt.refresh({ range: H2 })); // the row's own time stamp is this minute already
    const n0 = (await logRows()).length;
    await hub.appendRows('PeakHistory', [cnB0]);
    try {
      if (down === 'the row') hub.updateRow = async (t, ...a) => { if (t === 'Invoices') throw new Error('row down'); return orig.update(t, ...a); };
      await at(min, () => dt.after('history_pull'));
    } finally { hub.updateRow = orig.update; }
    for (let i = 0; i < 3; i++) await at(min, () => dt.after('history_pull'));
    assert.deepEqual((await logRows()).slice(n0).map((c) => [c.ivNo, c.dealTypeChangedAt, c.previousDealType, c.dealType]), [['IV-B1', min, 'Recurring/Expansion', 'New Logo']], down);
    // Back and forth in one minute is two real changes more: each has its own entry.
    await hub.updateRow('PeakHistory', (await hub.readTable('PeakHistory')).find((h) => h.peakCnId === 'cB0')._row, { status: 'Voided' });
    await at(min, () => dt.after('history_pull'));
    await hub.updateRow('PeakHistory', (await hub.readTable('PeakHistory')).find((h) => h.peakCnId === 'cB0')._row, { status: 'Approve' });
    await at(min, () => dt.after('history_pull'));
    assert.deepEqual((await logRows()).slice(n0).map((c) => c.dealType), ['New Logo', 'Recurring/Expansion', 'New Logo'], down);
  }
});

test('change log: a row put back in the book without its types keeps its history; the same change again is a second entry', async () => {
  for (const later of ['16/12/2026 09:00', '17/12/2026 11:00']) { // in the same minute, and after it
    await seedFixture();
    await at('30/09/2026 18:00', () => dt.refresh({ range: H2 }));
    const n0 = (await logRows()).length, mine = async () => (await logRows()).slice(n0).filter((c) => c.ivNo === 'IV-B1').map((c) => [c.dealTypeChangedAt, c.previousDealType, c.dealType, c.reason]);
    const cn = async (status) => { const h = (await hub.readTable('PeakHistory')).find((x) => x.peakCnId === 'cB0'); return h ? hub.updateRow('PeakHistory', h._row, { status }) : hub.appendRows('PeakHistory', [cnB0]); };
    await cn();
    await at('16/12/2026 09:00', () => dt.after('history_pull'));
    const first = ['16/12/2026 09:00', 'Recurring/Expansion', 'New Logo', 'cn:cB0'];
    assert.deepEqual(await mine(), [first]);
    // Outside the app: the row is as it was before any type, and the credit note is void.
    await cn('Voided');
    const row = (await byNo()).get('IV-B1');
    await hub.updateRow('Invoices', row._row, Object.fromEntries(['dealType', 'dealTypeBasis', 'priorIvNo', 'priorIssueDate', 'dealKey', 'keyFallback', 'dealTypeAt'].map((k) => [k, ''])));
    const again = await at(later, () => dt.after('import', ['pB1']));
    assert.equal(again.typeChanged, 0);
    const back = [later, 'New Logo', 'Recurring/Expansion', 'first-compute'];
    assert.deepEqual(await mine(), [first, back]);
    await cn('Approve');
    await at(later, () => dt.after('history_pull'));
    assert.deepEqual(await mine(), [first, back, [later, 'Recurring/Expansion', 'New Logo', 'cn:cB0']]);
    // Put back once more, and the type is what the log ends in: nothing to add.
    await hub.updateRow('Invoices', row._row, { dealType: '', dealTypeBasis: '', dealTypeAt: '' });
    await at(later, () => dt.after('import', ['pB1']));
    assert.equal((await mine()).length, 3); assert.equal((await byNo()).get('IV-B1').dealType, 'New Logo');
  }
});

test('change log: an unreadable log is an error in the export, not an empty list', async () => {
  await seedFixture();
  const read = hub.readTable;
  hub.readTable = async (t, o) => { if (t === 'DealTypeLog') throw new Error('log down'); return read(t, o); };
  try { await assert.rejects(dt.exportInputs(hub), /log down/); } finally { hub.readTable = read; }
});

test('an INV row with no PEAK id: the export and the log take the id of PEAK\'s copy (same number and date); the row itself stays blank', async () => {
  await seedFixture();
  const row = (await byNo()).get('IV-B1');
  await hub.updateRow('Invoices', row._row, { peakIvId: '' });
  await hub.appendRows('PeakHistory', [{ kind: 'INV', peakIvId: 'pB1', ivNo: 'IV-B1', issueDate: '15/09/2026', taxId: '0105500000022', contactCode: 'CB', preVat: 30000, status: 'Approved', qtNo: 'QT-B1' }].filter((h) => !FIX.history.some((x) => x.peakIvId === h.peakIvId)));
  await at('30/09/2026 18:00', () => dt.refresh({ range: H2 }));
  await hub.appendRows('PeakHistory', [cnB0]);
  await at('16/12/2026 09:30', () => dt.after('history_pull'));
  const sep = await exported('2026-09');
  assert.equal(sep.rows.find((r) => r.ivNo === 'IV-B1').peakIvId, 'pB1');
  assert.deepEqual(sep.typeChanges.map((c) => [c.ivNo, c.peakIvId]), [['IV-B1', 'pB1']]);
  assert.equal((await logRows()).pop().peakIvId, 'pB1');
  assert.equal((await byNo()).get('IV-B1').peakIvId, '');
});

test('an Invoices row with every cell blank is skipped everywhere, with no error', async () => {
  await seedFixture();
  const blank = Object.fromEntries(hub.TABLES.Invoices.map((c) => [c, '']));
  const input = await dt.exportInputs(hub);
  const want = dt.monthly(input, '2026-09');
  for (const b of [blank, Object.fromEntries(hub.TABLES.Invoices.map((c) => [c, null])), {}]) {
    const withBlank = { ...input, invoices: [b, ...input.invoices, { ...b }] };
    assert.deepEqual(dt.monthly(withBlank, '2026-09'), want);
    assert.equal((await dt.refresh({ range: H2, dryRun: true, input: withBlank })).changes.some((c) => !c.ivNo), false);
  }
});

test('segment list is a setting', async () => {
  await seedFixture();
  process.env.DEALTYPE_SEGMENTS = 'B2B,B2C';
  try {
    await dt.refresh({ range: H2 });
    const z = (await byNo()).get('IV-Z1');
    assert.equal(z.dealType, 'New Logo'); assert.equal(z.dealTypeBasis, 'new-taxid');
    assert.equal(z.dealTypeManual, 'Others');
  } finally { delete process.env.DEALTYPE_SEGMENTS; }
});

test('closed-month lock holds automatic updates, not the admin recompute', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  process.env.DEALTYPE_LOCK_BEFORE = '2026-10';
  try {
    const h = (await hub.readTable('PeakHistory')).find((x) => x.peakIvId === 'pB0');
    await hub.updateRow('PeakHistory', h._row, { status: 'Voided' });
    await dt.after('void');
    assert.equal((await byNo()).get('IV-B1').dealType, 'Recurring/Expansion'); // September: locked
    await dt.refresh({ range: H2 });
    assert.equal((await byNo()).get('IV-B1').dealType, 'New Logo');
  } finally { delete process.env.DEALTYPE_LOCK_BEFORE; }
});

test('preview for a new QT: by tax ID, today', () => {
  const input = { history: clone(FIX.history), invoices: clone(FIX.invoices), requests: [] };
  assert.deepEqual(dt.preview(input, '0105500000033', dt.dayMs('01/12/2026')), { dealType: 'Recurring/Expansion', basis: 'within-2y', priorIvNo: 'IV-C1', priorIssueDate: '15/09/2026' });
  assert.equal(dt.preview(input, '0105599999999', dt.dayMs('01/12/2026')).basis, 'new-taxid');
  assert.equal(dt.preview(input, '0105500000044', dt.dayMs('01/12/2026')).priorIvNo, 'IV-D1');
  assert.equal(dt.preview(input, '', 0).dealType, '');
});

test('opportunity ID from the request when the INV has no QT and no tag', () => {
  const input = { history: [], requests: [{ requestId: 'REQ-1', opportunityId: 'CRM-OPP-2026-00042' }],
    invoices: [{ ivNo: 'IV-1', peakIvId: 'p1', issueDate: '01/08/2026', segment: 'B2B', docStatus: 'Active', preVat: 100, taxId: '0105500000999', requestId: 'REQ-1' }] };
  const r = dt.compute(input).of(input.invoices[0]);
  assert.equal(r.dealKey, 'CRM-OPP-2026-00042'); assert.equal(r.keyFallback, '');
});

test('S7 monthly drill-down: counts, reasons, credit netting, PEAK side', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  const input = await dt.inputs(hub);
  const aug = dt.monthly(input, '2026-08');
  const g1 = aug.rows.find((r) => r.line === 'INV' && r.ivNo === 'IV-G1');
  assert.equal(g1.amount, 30000); assert.equal(g1.creditedToDate, 5000); assert.equal(g1.countsInKPI, true); assert.equal(g1.reason, 'recurring-expansion');
  const cn = aug.rows.filter((r) => r.line === 'CN' && r.ivNo === 'IV-G1');
  assert.deepEqual(cn.map((r) => [r.cnNo, r.amount, r.countsInKPI, r.reason]), [['CN-G1', -5000, true, 'credit-note'], ['CN-G1D', -99999, false, 'cn-not-approved']]);
  assert.equal(aug.rows.some((r) => r.ivNo === 'IV-Z1'), false);
  const sum = (t) => r2(aug.rows.filter((r) => r.countsInKPI && r.dealType === t).reduce((s, r) => s + r.amount, 0));
  assert.equal(aug.totals.newLogo, sum('New Logo'));
  assert.equal(aug.totals.recurringExpansion, sum('Recurring/Expansion'));
  assert.equal(aug.totals.net, r2(aug.totals.newLogo + aug.totals.recurringExpansion));
  assert.equal(aug.totals.net, r2(aug.totals.gross - aug.totals.credit));
  assert.equal(aug.totals.credit, aug.rows.filter((r) => r.line === 'CN' && r.countsInKPI).reduce((s, r) => s - r.amount, 0));
  // A credit note issued in September on the August INV: August stays as reported, September carries it (as PEAK does).
  const later = { ...input, history: input.history.concat([{ kind: 'CN', peakCnId: 'cG1s', cnNo: 'CN-G1S', peakIvId: 'pG1', ivNo: 'IV-G1', issueDate: '10/09/2026', preVat: 1000, status: 'Approved' },
    { kind: 'CN', peakCnId: 'cG1s', cnNo: 'CN-G1S', peakIvId: 'pG1', ivNo: 'IV-G1', issueDate: '10/09/2026', preVat: 1000, status: 'Approved' }]) };
  assert.deepEqual(dt.monthly(later, '2026-08').totals, aug.totals);
  const sep = dt.monthly(later, '2026-09');
  const sepCn = sep.rows.filter((r) => r.line === 'CN');
  assert.equal(sepCn.length, 1, 'the same credit note pulled twice is listed once');
  assert.equal(sep.totals.credit, 1000); assert.equal(sep.peak.cnPreVat, 1000);
  assert.equal(sep.totals.recurringExpansion, r2(sep.rows.filter((r) => r.countsInKPI && r.dealType === 'Recurring/Expansion').reduce((s, r) => s + r.amount, 0)));
  const jul = dt.monthly(input, '2026-07');
  const k1 = jul.rows.find((r) => r.ivNo === 'IV-K1');
  assert.equal(k1.countsInKPI, false); assert.equal(k1.reason, 'void');
  // PEAK side of August, on the same INVs: approved INVs less approved credit notes (the draft CN is out); equal to the KPI.
  assert.equal(aug.peak.cnPreVat, 5000);
  assert.equal(aug.totals.diffVsPeak, 0, JSON.stringify([aug.totals, aug.peak]));
  assert.throws(() => dt.monthly(input, '2026-8'), /YYYY-MM/);
});

const R6 = ['dealType', 'dealTypeBasis', 'priorIvNo', 'priorIssueDate', 'dealKey', 'taxId', 'peakIvId', 'preVat'];
const H2_MONTHS = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];

test('fixture covers the 9 Data Engineer cases + B2S, each on a row with an expected result', () => {
  assert.equal(Object.keys(FIX.cases).length, 10);
  for (const [c, ivs] of Object.entries(FIX.cases)) for (const iv of ivs) assert.ok(FIX.expected[iv], `${c}: ${iv} has an expected result`);
});

test('R1 taxIdMissing: every row with no 13-digit tax ID is flagged and keys on the PEAK contact code', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  assert.equal(dt.taxIdMissing({ taxId: '' }), true);
  assert.equal(dt.taxIdMissing({ taxId: '010550000001' }), true, '12 digits');
  assert.equal(dt.taxIdMissing({ taxId: '0105-5000-00011' }), false, 'dashes are fine');
  assert.equal(dt.taxIdMissing({ taxId: '0105500000011' }), false);
  // A blank tax ID on a peak-auto row and on an imported row of another segment (R1 covers every source / segment).
  await hub.appendRows('Invoices', [{ ivNo: 'IV-Q1', peakIvId: 'pQ1', issueDate: '02/11/2026', segment: 'B2B', docStatus: 'Active', preVat: 1000, taxId: '', clientCode: 'CQ', source: 'peak-auto' },
    { ivNo: 'IV-Q2', issueDate: '03/11/2026', segment: 'B2S', docStatus: 'Active', preVat: 500, taxId: '', clientCode: 'CQ2', source: 'import' }]);
  await dt.refresh({ range: H2 });
  const cov = (await ph.coverage()).taxIdMissing;
  assert.deepEqual(cov.ivNos.sort(), ['IV-H1', 'IV-Q1', 'IV-Q2']);
  assert.equal(cov.withoutFlag, 0, 'H2 rows with a blank tax ID and no flag');
  assert.equal(cov.withoutContactCode, 0);
  const rows = await byNo();
  assert.equal(rows.get('IV-Q1').keyFallback, 'contactCode,peakIvId');
  assert.equal(rows.get('IV-Q1').dealType, 'New Logo');
  const nov = dt.monthly(await dt.inputs(hub), '2026-11').rows.find((r) => r.ivNo === 'IV-Q1');
  assert.equal(nov.taxIdMissing, true); assert.equal(nov.contactCode, 'CQ'); assert.match(nov.notes, /taxid-missing:key=CQ/);
});

test('R6 export: every row has the trace fields and the counted rows add up to the KPI, month by month and over H2', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  const input = await dt.inputs(hub);
  let kpi = { newLogo: 0, recurringExpansion: 0 }, sum = { newLogo: 0, recurringExpansion: 0 };
  for (const m of H2_MONTHS) {
    const out = dt.monthly(input, m);
    for (const r of out.rows) for (const k of R6) assert.ok(k in r, `${m} ${r.ivNo} has ${k}`);
    for (const r of out.rows.filter((x) => x.line === 'INV' && x.countsInKPI)) { assert.ok(r.peakIvId && r.dealKey && r.dealTypeBasis, r.ivNo); assert.ok(r.taxId || r.taxIdMissing || /personal-id/.test(r.notes), r.ivNo); }
    kpi.newLogo += out.totals.newLogo; kpi.recurringExpansion += out.totals.recurringExpansion;
    for (const r of out.rows.filter((x) => x.countsInKPI)) sum[r.dealType === 'New Logo' ? 'newLogo' : 'recurringExpansion'] += r.amount;
    assert.equal(r2(out.totals.byInvoice.newLogo + out.totals.byInvoice.recurringExpansion), out.totals.net, m);
    const want = FIX.expectedKpiByMonth[m];
    if (want) assert.deepEqual({ newLogo: out.totals.newLogo, recurringExpansion: out.totals.recurringExpansion, byInvoice: out.totals.byInvoice }, want, m);
  }
  assert.deepEqual({ newLogo: r2(sum.newLogo), recurringExpansion: r2(sum.recurringExpansion) }, { newLogo: r2(kpi.newLogo), recurringExpansion: r2(kpi.recurringExpansion) });
  // The fixture's H2 KPI (pre-VAT, net of credit notes), for the Data Engineer's re-run.
  assert.deepEqual({ newLogo: r2(kpi.newLogo), recurringExpansion: r2(kpi.recurringExpansion) }, FIX.expectedKpiH2);
});

test('R5: per-INV and per-deal results may differ; every difference is explained on its INV', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  const input = await dt.inputs(hub);
  const all = H2_MONTHS.flatMap((m) => dt.monthly(input, m).rows.filter((r) => r.line === 'INV'));
  const row = (iv) => all.find((r) => r.ivNo === iv);
  // 2nd installment: the deal says New Logo (its first INV IV-A1 was the first purchase); alone, IV-A2 would be a repeat.
  const a2 = row('IV-A2');
  assert.equal(a2.dealType, 'New Logo'); assert.equal(a2.invoiceDealType, 'Recurring/Expansion'); assert.equal(a2.invoicePriorIvNo, 'IV-A1');
  assert.equal(a2.firstIvNo, 'IV-A1'); assert.match(a2.notes, /deal-vs-invoice:first INV of deal IV-A1/);
  assert.equal(row('IV-J2').invoiceDealType, 'Recurring/Expansion'); assert.match(row('IV-J2').notes, /deal-vs-invoice/);
  // First INVs agree.
  assert.equal(row('IV-A1').invoiceDealType, 'New Logo'); assert.doesNotMatch(row('IV-A1').notes, /deal-vs-invoice/);
  // Every row whose two results differ carries the note, and only those.
  for (const r of all.filter((x) => x.countsInKPI)) assert.equal(/deal-vs-invoice/.test(r.notes), r.invoiceDealType !== r.dealType, r.ivNo);
  // The deal-vs-invoice totals are the sum of those rows.
  const oct = dt.monthly(input, '2026-10');
  assert.deepEqual(oct.totals.dealVsInvoice, { rows: 1, amount: 50000 });
  assert.equal(oct.totals.byInvoice.recurringExpansion - oct.totals.recurringExpansion, 50000);
  // No deal group: the INV is its own deal, flagged.
  const i1 = row('IV-I1');
  assert.equal(i1.keyFallback, 'peakIvId'); assert.equal(i1.dealKey, 'pI1'); assert.match(i1.notes, /no-deal-group/);
});

test('one company under several tax IDs, and one tax ID under several contact codes: by the rule, with a note', async () => {
  await seedFixture();
  await dt.refresh({ range: H2 });
  const input = await dt.inputs(hub);
  const rows = H2_MONTHS.flatMap((m) => dt.monthly(input, m).rows);
  const m1 = rows.find((r) => r.ivNo === 'IV-M1');
  assert.equal(m1.dealType, 'New Logo', 'another tax ID of the same group is another customer');
  assert.match(m1.notes, /company-multi-taxid:0105500000144/);
  const o1 = rows.find((r) => r.ivNo === 'IV-O1');
  assert.equal(o1.dealType, 'Recurring/Expansion'); assert.equal(o1.priorIvNo, 'IV-O0');
  assert.match(o1.notes, /taxid-multi-contact:CO1\|CO2|taxid-multi-contact:CO2\|CO1/);
  assert.equal(dt.nameKey('บริษัท มัลติ กรุ๊ป จำกัด'), dt.nameKey('มัลติ กรุ๊ป จำกัด (มหาชน)'));
});

test('S1 pull: list pages, tax ID from the contact when the document has none, upsert by PEAK id, per-month summary', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const invs = Array.from({ length: 13 }, (_, i) => ({ id: 'v' + i, code: 'IV-' + i, issuedDate: `2026-08-${String(i + 1).padStart(2, '0')}`, contactCode: i % 2 ? 'C1' : 'C2',
    preTaxAmount: 1000, status: i === 12 ? 'Voided' : 'Approve', referenceCode: 'QT-' + i, tags: i === 3 ? [{ name: 'CRM-OPP-2026-00007' }] : [] }));
  const cns = [{ id: 'cn1', code: 'CN-1', issuedDate: '2026-08-20', contactCode: 'C1', preTaxAmount: 400, status: 'Approve', invoiceId: 'v1', invoiceCode: 'IV-1' }];
  let contactReads = 0, taxOf = (c) => (c === 'C1' ? '0105500000011' : '');
  await withPeak(live({ Invoices: invs, CreditNotes: cns }, (c) => { contactReads++; return taxOf(c); }), async (sent) => {
    const out = await ph.pull('2026-08-01', '2026-08-31');
    assert.deepEqual([out.read.inv, out.read.cn, out.added], [12, 1, 13], 'a voided INV is not in the list'); assert.equal(contactReads, 2);
    assert.equal(sent.filter((x) => x === 'Invoices').length, 12, 'each INV is read once');
    const rows = await hub.readTable('PeakHistory');
    const v1 = rows.find((r) => r.peakIvId === 'v1' && r.kind === 'INV');
    assert.equal(v1.taxId, '0105500000011'); assert.equal(v1.taxIdFrom, 'contact'); assert.equal(v1.issueDate, '02/08/2026');
    assert.equal(rows.find((r) => r.peakIvId === 'v3').opportunityId, 'CRM-OPP-2026-00007');
    const cn = rows.find((r) => r.kind === 'CN');
    assert.equal(cn.peakIvId, 'v1'); assert.equal(cn.cnNo, 'CN-1'); assert.equal(cn.issueDate, '20/08/2026'); assert.equal(cn.contactCode, 'C1'); assert.equal(cn.status, 'Approve');
    assert.deepEqual(out.months, [{ month: '2026-08', inv: 12, invPreVat: 12000, cn: 1, cnPreVat: 400, voidOrDraft: 0 }]);
    // Again: nothing new; a changed amount updates the same row (no duplicate), and only that INV is read again.
    invs[0].preTaxAmount = 1500; sent.length = 0;
    const again = await ph.pull('2026-08-01', '2026-08-31');
    assert.equal(again.added, 0); assert.equal(again.updated, 1); assert.deepEqual(sent.sort(), ['CreditNotes/list', 'Invoices', 'Invoices/list']);
    assert.equal((await hub.readTable('PeakHistory')).length, 13);
    const cov = await ph.coverage({ from: '2026-08-01', to: '2026-08-31' });
    assert.equal(cov.rows, 13);
    assert.equal(again.contactReads, 0, 'contacts already read (C2 with no tax ID too) are not read again');
    // A person's ID card number is never stored; the contact code stands for the customer.
    invs.push({ id: 'vP', code: 'IV-P', issuedDate: '2026-08-25', contactCode: 'C9', preTaxAmount: 900, status: 'Approve', taxNumber: '1101700000001' },
      { id: 'vQ', code: 'IV-Q', issuedDate: '2026-08-26', contactCode: 'C8', preTaxAmount: 900, status: 'Approve' });
    taxOf = () => '3100500000002';
    const before = contactReads;
    await ph.pull('2026-08-01', '2026-08-31');
    const h2 = await hub.readTable('PeakHistory');
    for (const id of ['vP', 'vQ']) { const r = h2.find((x) => x.peakIvId === id); assert.equal(r.taxId, ''); assert.equal(r.taxIdFrom, 'personal'); }
    assert.equal(contactReads - before, 1);
    assert.ok(!JSON.stringify(h2).includes('1101700000001') && !JSON.stringify(h2).includes('3100500000002'), 'no ID card number stored');
    const third = await ph.pull('2026-08-01', '2026-08-31');
    assert.equal(third.contactReads, 0, 'a person\'s contact is not read again either');
    await assert.rejects(ph.pull('2024-06-01', '2024-06-30'), /2024-07-01/);
    await assert.rejects(ph.pull('2026-08-01', '2026-10-01'), /31/);
  });
});

test('peak.listInvoices / listCreditNotes: reads up to PEAK\'s own total; an unknown or short answer is an error, never "no documents"', async () => {
  const docs = (n, day = '20260815') => Array.from({ length: n }, (_, i) => inv('p' + i, day));
  const pages = [];
  const ask = async (answer, fn) => { pages.length = 0; await withPeak((path, q) => { pages.push(Number(q.get('page'))); return answer(path.split('/')[0], Object.fromEntries(q)); }, fn); };
  const A = ['20260801', '20260831'];
  await ask((k, q) => shape.list(k, docs(230), q), async (sent) => {
    const o = await peak.listInvoices(...A); assert.equal(o.docs.length, 230); assert.equal(o.truncated, false); assert.deepEqual(pages, [1, 2, 3]);
    assert.ok(sent.includes('Invoices/list') && !sent.includes('Invoices'), 'the list has its own address');
  });
  await ask((k, q) => shape.list(k, docs(13), q, { most: 10 }), async () => { assert.equal((await peak.listCreditNotes(...A)).docs.length, 13); assert.deepEqual(pages, [1, 2], 'fewer rows a page than asked for'); });
  await ask((k, q) => shape.list(k, [], q), async () => { assert.deepEqual(await peak.listInvoices(...A), { docs: [], truncated: false }); assert.deepEqual(pages, [1]); });
  // Never-ending list: stop at maxPages and say the list is not whole.
  await ask((k, q) => shape.list(k, docs(2000), q), async () => {
    assert.equal((await peak.listInvoices(...A, { maxPages: 5 })).truncated, true); assert.equal(pages.length, 5);
    pages.length = 0; assert.equal((await peak.listInvoices(...A)).truncated, true); assert.equal(pages.length, peak.LIST_MAX_PAGES);
  });
  // The same page again (page number ignored), or fewer documents than PEAK's total.
  await ask((k, q) => shape.list(k, docs(150), { ...q, page: 1 }), async () => { await assert.rejects(peak.listInvoices(...A), /100 จาก 150/); assert.deepEqual(pages, [1, 2]); });
  // What /Invoices answers when it is asked with dates (the old code took it for "0 documents"), and other odd answers.
  const { totalInvoice, ...noTotal } = shape.list('Invoices', docs(2), { dateStart: A[0], dateEnd: A[1] }).PeakInvoices;
  for (const odd of [shape.detail('Invoices', docs(2), { dateStart: A[0] }), { PeakInvoices: noTotal }, {}, { PeakInvoices: { invoices: [{ code: 'IV-1', issuedDate: A[0] }], totalInvoice: 1 } }]) {
    await ask(() => odd, async () => { await assert.rejects(peak.listInvoices(...A), /ไม่ใช่รูปแบบที่รู้จัก/); assert.equal(pages.length, 1); });
  }
  // A document outside the dates: PEAK ignored the filter → stop after the first call.
  await ask((k, q) => shape.list(k, [...docs(20), inv('old', '20250101')], q, { onlyDates: false }), async () => { await assert.rejects(peak.listInvoices(...A), /20250101/); assert.deepEqual(pages, [1]); });
});

// A fake PEAK behind fetch: every HTTP request really sent is in `sent`, so the reported call count can be checked.
async function withPeak(answer, fn) {
  const realFetch = global.fetch, was = { ...process.env }, sent = [];
  Object.assign(process.env, { PEAK_MODE: 'uat', PEAK_CONNECT_ID: 'x', PEAK_USER_TOKEN: 'y', PEAK_PASSWORD: 'k' }); // nothing leaves the machine
  peak._test.reset();
  global.fetch = async (url) => {
    const u = new URL(String(url));
    const path = u.pathname.split('/v1/')[1];
    sent.push(path);
    if (path === 'ClientToken') return new Response(JSON.stringify({ PeakClientToken: { token: 't', resCode: '200' } }));
    const a = await answer(path, u.searchParams, sent.length);
    return a instanceof Response ? a : new Response(JSON.stringify(a));
  };
  try { await fn(sent); } finally { global.fetch = realFetch; peak._test.reset(); for (const k of ['PEAK_MODE', 'PEAK_CONNECT_ID', 'PEAK_USER_TOKEN', 'PEAK_PASSWORD']) { if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; } }
}
const inv = (id, day, o = {}) => ({ id, code: 'IV-' + id, issuedDate: day, contactCode: 'C1', preTaxAmount: 100, netAmount: 107, status: 'Approve', ...o });
// PEAK as it answers live (test/peakshape.js), holding these documents. taxOf: the tax ID of a contact code.
const live = (docs, taxOf = () => '') => (path, q) => {
  const [kind, list] = path.split('/'), o = Object.fromEntries(q);
  if (kind === 'Contacts') return { PeakContacts: { resCode: '200', contacts: [{ id: 'k', code: o.code, name: 'x', taxNumber: taxOf(o.code) }] } };
  return shape[list ? 'list' : 'detail'](kind, docs[kind] || [], o);
};

test('pull reports the PEAK calls really sent (retries included); a dry run reads the lists only and says what a real run needs', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  let limited = false;
  const docs = { Invoices: Array.from({ length: 12 }, (_, i) => inv('d' + i, '20260805', { contactCode: i ? 'C1' : 'C2' })) };
  const answer = (path, q) => {
    if (path === 'Invoices/list' && !limited) { limited = true; return new Response(JSON.stringify({ error: 'RATE_LIMITED', retryAfterSeconds: 0.01 }), { status: 429 }); }
    return live(docs, () => '0105500000011')(path, q);
  };
  const used = [];
  for (const dryRun of [true, false]) {
    limited = false;
    await withPeak(answer, async (sent) => {
      const out = await ph.pull('2026-08-01', '2026-08-31', { dryRun });
      const count = (k) => sent.filter((x) => x === k).length;
      assert.equal(out.peakCalls, sent.length, JSON.stringify(sent));
      assert.deepEqual([count('ClientToken'), count('Invoices/list'), count('CreditNotes/list'), count('Invoices'), count('Contacts')], [1, 2, 1, ...(dryRun ? [0, 0] : [12, 2])]);
      const { contactCodes, ...toRead } = out.toRead; assert.deepEqual(toRead, { documents: 12, contacts: 2 });
      assert.equal(contactCodes && new Set(contactCodes).size, dryRun ? 2 : undefined, 'a dry run names the contacts, so several ranges can be added up without counting one twice');
      assert.match(out.quotaNote, new RegExp(`${sent.length} ครั้ง`)); assert.equal(/dry run.*12 ครั้ง.*2 ครั้ง/.test(out.quotaNote), dryRun);
      assert.equal(out.added, 12); assert.equal(out.truncated, false);
      assert.equal((await hub.readTable('PeakHistory')).length, dryRun ? 0 : 12);
      used.push(out.peakCalls);
    });
  }
  const log = (await hub.readTable('SyncLog')).filter((l) => l.source === 'peakhistory');
  assert.deepEqual(log.map((l) => l.event), ['history_dryrun', 'history_pull']);
  assert.deepEqual(log.map((l) => Number(/PEAK (\d+) calls/.exec(l.detail)[1])), used);
});

test('maxCalls: a run that could need more stops after the lists and stores nothing; retries never go past it; the spend is told per month', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const docs = { Invoices: Array.from({ length: 12 }, (_, i) => inv('m' + i, '20260805', { contactCode: i ? 'C1' : 'C2' })), CreditNotes: [inv('mc', '20260806', { code: 'CN-m', invoiceId: 'm1', invoiceCode: 'IV-m1' })] };
  const pull = (o) => ph.pull('2026-08-01', '2026-08-31', o), stored = async () => (await hub.readTable('PeakHistory')).length;
  const last = async () => (await hub.readTable('SyncLog')).filter((l) => l.source === 'peakhistory').at(-1).event;
  // token 1 + lists 2 + documents 13 + contacts 2 + the three status lists a credit note may need = 21
  await withPeak(live(docs, () => '0105500000011'), async (sent) => {
    for (const wrong of [0, -1, 1.5, '5', NaN]) await assert.rejects(pull({ maxCalls: wrong }), /maxCalls/);
    assert.equal(sent.length, 0);
    const out = await pull({ maxCalls: 20 });
    assert.deepEqual([out.truncated, out.added, out.peakCalls, sent.length, await stored(), await last()], [true, 0, 3, 3, 0, 'history_pull_truncated']);
    assert.match(out.message, /ถึง 21 ครั้ง เกินเพดาน 20 ครั้ง/); assert.deepEqual(out.toRead, { documents: 13, contacts: 2 });
  });
  await withPeak(live(docs, () => '0105500000011'), async (sent) => {
    const out = await pull({ maxCalls: 21 });
    assert.deepEqual([out.truncated, out.added, out.peakCalls, await last()], [false, 13, sent.length, 'history_pull']); assert.ok(sent.length <= 21);
    assert.equal(out.touched, undefined, 'the list for the deal type step is not part of the answer');
  });
  // PEAK keeps answering "too many requests": the retries stop at the limit, and the run is not taken for a complete one.
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const busy = (path, q) => (path === 'Invoices' ? new Response(JSON.stringify({ error: 'RATE_LIMITED', retryAfterSeconds: 0.01 }), { status: 429 }) : live(docs)(path, q));
  await withPeak(busy, async (sent) => {
    await assert.rejects(pull({ maxCalls: 21 }), (e) => { assert.match(e.message, /ครบเพดานเรียก PEAK 21 ครั้ง.*ไปแล้ว 21 ครั้ง/); assert.equal(e.status, 409); return true; });
    assert.equal(sent.length, 21); assert.deepEqual([await stored(), await last()], [0, 'history_pull_failed']);
  });
  await hub.appendRows('SyncLog', [{ at: '30/11/2026 10:00', source: 'peakhistory', event: 'history_dryrun', reference: 'x', detail: 'INV 1 · CN 0 · +1 ~0 · PEAK 4 calls' }, { at: '30/11/2026 11:00', source: 'peakhistory', event: 'history_pull_failed', reference: 'x', detail: 'y · PEAK 6 calls' }]);
  const { peakCalls, pulled } = await ph.coverage(), month = hub.sheetDateTime().slice(0, 10).split('/');
  assert.equal(peakCalls['2026-11'], 10, 'dry runs and failed runs were sent too'); assert.equal(peakCalls[`${month[2]}-${month[1]}`], 21);
  assert.deepEqual(pulled, [], 'a failed, a cut or a dry run is not a range pulled');
  await withPeak(live({ Invoices: docs.Invoices.slice(0, 2), CreditNotes: [] }, () => '0105500000011'), () => pull());
  assert.deepEqual((await ph.coverage()).pulled, ['2026-08-01..2026-08-31']);
});

test('a contact PEAK does not answer (500, 429, dropped line, odd answer) fails the pull: nothing stored, no day covered; the next pull is whole', async () => {
  const docs = { Invoices: [inv('k1', '20260805', { contactCode: 'CA' }), inv('k2', '20260806', { contactCode: 'CB' })] };
  const ok = live(docs, () => '0105500000011');
  const drop = () => { throw new TypeError('fetch failed'); };
  const faults = { 500: () => new Response('down', { status: 500 }), '429 long wait': () => new Response(JSON.stringify({ retryAfterSeconds: 40 }), { status: 429 }), dropped: drop, odd: () => ({ Message: 'ok' }), 'inner 500': () => ({ PeakContacts: { resCode: '500', resDesc: 'down' } }) };
  for (const [name, fault] of Object.entries(faults)) {
    fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
    await withPeak((path, q) => (path === 'Contacts' && q.get('code') === 'CB' ? fault() : ok(path, q)), async (sent) => {
      const began = Date.now();
      await assert.rejects(ph.pull('2026-08-01', '2026-08-31'), (e) => { assert.ok(e.status >= 400, name); assert.match(e.message, /อ่านผู้ติดต่อ CB ไม่ได้/, name); assert.match(e.message, new RegExp(`ไปแล้ว ${sent.length} ครั้ง`)); return true; });
      assert.ok(Date.now() - began < 3000, 'a long wait is not waited for');
      assert.equal(sent.filter((x) => x === 'Contacts').length, ['500', 'dropped'].includes(name) ? 3 : 2, `${name}: tried once more only when PEAK failed or the line dropped`);
    });
    assert.equal((await hub.readTable('PeakHistory')).length, 0, name);
    assert.deepEqual((await hub.readTable('SyncLog')).map((l) => l.event), ['history_pull_failed']);
    assert.deepEqual((await ph.coverage()).pulled, []);
    await withPeak(ok, () => ph.pull('2026-08-01', '2026-08-31'));
    assert.deepEqual((await hub.readTable('PeakHistory')).map((h) => h.taxId), ['0105500000011', '0105500000011']);
  }
  // A blip: one 500 on a document and one dropped contact read cost one more call each, and the pull is whole.
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const hit = new Set(), first = (k) => !hit.has(k) && !!hit.add(k);
  await withPeak((path, q) => (path === 'Invoices' && first('i') ? new Response('x', { status: 503 }) : path === 'Contacts' && first('c') ? drop() : ok(path, q)), async (sent) => {
    const out = await ph.pull('2026-08-01', '2026-08-31'); assert.deepEqual([out.added, out.peakCalls, sent.length], [2, 9, 9]);
  });
});

test('a document without its amount, pre-VAT or date fails the pull by its number; a stored row like that is read again', async () => {
  const good = [inv('g1', '20260805'), inv('g2', '20260806')];
  const cn = (o) => ({ id: 'q1', code: 'CN-q1', issuedDate: '20260810', contactCode: 'C1', preTaxAmount: 50, netAmount: 53.5, vatAmount: 3.5, status: 'Approve', invoiceId: 'g1', invoiceCode: 'IV-g1', ...o });
  // The list always has the date and the net; what is missing is missing from the document itself.
  const peakOf = (docs, broken) => (path, q) => { const [kind, list] = path.split('/'); const a = live(docs, () => '0105500000011')(path, q); if (list || kind === 'Contacts') return a; const s = JSON.parse(JSON.stringify(a)); const box = Object.values(s)[0], l = box.invoices || box.creditNotes; l.forEach((d) => { for (const [id, off] of Object.entries(broken)) if (d.id === id || (d.transactions && d.transactions.id === id)) off(d); }); return s; };
  const cut = (...k) => (d) => k.forEach((x) => { delete d[x]; if (d.transactions) delete d.transactions[x]; });
  const cases = [['IV-g2', { g2: cut('preTaxAmount', 'netAmount', 'vatAmount') }, /ยอดก่อน VAT/], ['IV-g2', { g2: cut('preTaxAmount', 'vatAmount') }, /ยอดก่อน VAT/], ['IV-g2', { g2: (d) => { d.preTaxAmount = 0; } }, /ยอดก่อน VAT/],
    ['IV-g2', { g2: cut('issuedDate') }, /วันที่/], ['CN-q1', { q1: cut('preTaxAmount', 'netAmount', 'vatAmount') }, /ยอดก่อน VAT/]];
  for (const [code, broken, what] of cases) {
    fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
    const docs = { Invoices: good, CreditNotes: [cn()] };
    await withPeak(peakOf(docs, broken), async () => {
      await assert.rejects(ph.pull('2026-08-01', '2026-08-31'), (e) => { assert.equal(e.status, 502); assert.ok(e.message.includes(code), e.message); assert.match(e.message, what); return true; });
    });
    assert.equal((await hub.readTable('PeakHistory')).length, 0); assert.deepEqual((await ph.coverage()).pulled, []);
    await withPeak(peakOf(docs, {}), async () => { assert.equal((await ph.pull('2026-08-01', '2026-08-31')).added, 3); });
  }
  // net and VAT together are enough; a draft needs no amount; an INV of 0 baht is 0 baht.
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const docs = { Invoices: [inv('z1', '20260805', { vatAmount: 7 }), inv('z2', '20260806', { status: 'Draft' }), inv('z3', '20260807', { preTaxAmount: 0, netAmount: 0 })] };
  await withPeak(peakOf(docs, { z1: cut('preTaxAmount'), z2: cut('preTaxAmount', 'netAmount', 'vatAmount') }), async () => { assert.equal((await ph.pull('2026-08-01', '2026-08-31')).added, 3); });
  const at = async (id) => (await hub.readTable('PeakHistory')).find((h) => h.peakIvId === id);
  assert.deepEqual([Number((await at('z1')).preVat), Number((await at('z3')).preVat)], [100, 0]);
  // A row an older version stored with no amount: read again by the next pull, z3 is not.
  await hub.updateRow('PeakHistory', (await at('z1'))._row, { preVat: 0 });
  await withPeak(peakOf(docs, {}), async (sent) => { const o = await ph.pull('2026-08-01', '2026-08-31'); assert.equal(o.updated >= 1, true); assert.equal(sent.filter((x) => x === 'Invoices').length, 2, 'z1 and the draft'); });
  assert.equal(Number((await at('z1')).preVat), 100);
  // A stored INV PEAK no longer lists, answered with blanks: what is known stays, and an approved one without its amount stops the pull.
  const moved = { Invoices: [inv('z1', '20260905', { vatAmount: 7 })] };
  await withPeak(peakOf(moved, { z1: cut('preTaxAmount', 'netAmount') }), async () => { await assert.rejects(ph.pull('2026-08-05', '2026-08-05'), /IV-z1 มาไม่ครบ/); });
  assert.deepEqual([(await at('z1')).issueDate, (await at('z1')).status], ['05/08/2026', 'Approve']);
});

test('one run never sends more than PEAK takes in a minute: documents + contacts are counted before the first is read', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const lots = (n, m) => ({ Invoices: Array.from({ length: n }, (_, i) => inv('w' + i, '20260805', { contactCode: 'W' + (i % m) })) });
  for (const [dryRun, maxCalls] of [[false, undefined], [false, 500], [true, undefined], [true, 25]]) await withPeak(live(lots(70, 70)), async (sent) => {
    const out = await ph.pull('2026-08-01', '2026-08-31', { dryRun, maxCalls });
    assert.deepEqual([out.truncated, out.added, sent.length, out.peakCalls, out.toRead.documents, out.toRead.contacts], [true, 0, 3, 3, 70, 70]); assert.match(out.message, new RegExp(`143 ครั้ง เกินเพดาน ${ph.RUN_MAX} ครั้ง`));
  });
  await withPeak(live(lots(100, 12)), async (sent) => { const out = await ph.pull('2026-08-01', '2026-08-31', { maxCalls: 500 }); assert.deepEqual([out.truncated, out.added, sent.length], [false, 100, 116]); assert.ok(sent.length <= ph.RUN_MAX); });
});

test('monthly limit: the pulls of a month stop by themselves before the last call over it, then go on where they stopped', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const was = process.env.PEAK_HISTORY_MONTH_MAX;
  const docs = { Invoices: Array.from({ length: 12 }, (_, i) => inv('y' + i, `202608${String(i + 1).padStart(2, '0')}`, { contactCode: 'Y' + i })) };
  const day = (n) => `2026-08-${String(n).padStart(2, '0')}`, log = async () => (await hub.readTable('SyncLog')).filter((l) => l.source === 'peakhistory');
  const [d, m, y] = hub.sheetDateTime().slice(0, 10).split('/');
  // Last month does not count; another source's line does not either.
  await hub.appendRows('SyncLog', [{ at: `01/${m}/${y - 1} 10:00`, source: 'peakhistory', event: 'history_pull', reference: 'x', detail: 'y · PEAK 900 calls' }, { at: `${d}/${m}/${y} 00:01`, source: 'other', event: 'z', reference: 'x', detail: 'y · PEAK 900 calls' }]);
  try {
    process.env.PEAK_HISTORY_MONTH_MAX = '20';
    let total = 0;
    await withPeak(live(docs, () => '0105500000011'), async (sent) => {
      const run = async (a, b, o) => ph.pull(day(a), day(b), o);
      const one = await run(1, 4); assert.deepEqual([one.added, one.peakCalls, one.month], [4, 11, { used: 11, max: 20 }]); // token, 2 lists, 4 INVs, 4 contacts
      const two = await run(5, 8); assert.equal(two.truncated, true); assert.match(two.message, /เกินเพดาน 9 ครั้ง \(เดือนนี้เหลือ 9 จาก 20\)/); assert.equal(two.peakCalls, 2);
      const three = await run(5, 6); assert.deepEqual([three.added, three.peakCalls, three.month.used], [2, 6, 19]);
      total = sent.length; assert.equal(total, 19);
      // One call left: used, then refused by itself. Nothing is stored, and the next one does not reach PEAK at all.
      await assert.rejects(run(7, 7), /ครบเพดานเรียก PEAK 1 ครั้ง/); assert.equal(sent.length, 20);
      for (const o of [{}, { dryRun: true }, { maxCalls: 1 }]) await assert.rejects(run(7, 7, o), (e) => { assert.equal(e.status, 409); assert.match(e.message, /ครบเพดาน 20 ครั้งแล้ว \(ใช้ไป 20\)/); return true; });
      assert.equal(sent.length, 20); assert.equal((await hub.readTable('PeakHistory')).length, 6);
      assert.equal((await ph.coverage()).peakCalls[`${y}-${m}`], 20); assert.deepEqual((await log()).slice(-3).map((l) => l.event), ['history_pull_refused', 'history_pull_refused', 'history_pull_refused']);
      // Allowed more: goes on, reads nothing twice and stores nothing twice.
      process.env.PEAK_HISTORY_MONTH_MAX = '60'; sent.length = 0;
      const rest = await run(1, 12); assert.deepEqual([rest.added, rest.updated, sent.filter((x) => x === 'Invoices').length, sent.filter((x) => x === 'Contacts').length], [6, 0, 6, 6]);
      const ids = (await hub.readTable('PeakHistory')).map((h) => h.peakIvId); assert.equal(ids.length, 12); assert.equal(new Set(ids).size, 12);
    });
  } finally { if (was === undefined) delete process.env.PEAK_HISTORY_MONTH_MAX; else process.env.PEAK_HISTORY_MONTH_MAX = was; }
});

test('one pull at a time: two at once store each document once; a dead run keeps its calls and frees the way after a while; no SyncLog = no PEAK call', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const docs = { Invoices: Array.from({ length: 6 }, (_, i) => inv('t' + i, '20260805')) };
  const slow = async (path, q) => { await new Promise((r) => setTimeout(r, 20)); return live(docs, () => '0105500000011')(path, q); };
  const pull = (o) => ph.pull('2026-08-01', '2026-08-31', o);
  await withPeak(slow, async (sent) => {
    const got = await Promise.allSettled([pull(), pull(), pull({ dryRun: true })]);
    assert.deepEqual(got.map((x) => x.status).sort(), ['fulfilled', 'rejected', 'rejected']);
    for (const x of got) if (x.reason) { assert.equal(x.reason.status, 409); assert.match(x.reason.message, /กำลังทำงานอยู่/); }
    assert.equal(sent.length, got.find((x) => x.value).value.peakCalls);
  });
  assert.equal((await hub.readTable('SyncLog')).filter((l) => l.source === 'peakhistory').length, 3, 'one line a run');
  // A run whose function was cut: its line stays as "running" with all it was allowed to send.
  const [, m, y] = hub.sheetDateTime().slice(0, 10).split('/'), before = (await ph.coverage()).peakCalls[`${y}-${m}`];
  const cut = (ago) => hub.appendRows('SyncLog', [{ at: hub.sheetDateTime(), source: 'peakhistory', event: 'history_running', reference: 'x', detail: `run ${Date.now() - ago}-dead · PEAK 120 calls` }]);
  await cut(80e3); assert.equal((await ph.coverage()).peakCalls[`${y}-${m}`], before + 120);
  await withPeak(slow, async () => { assert.equal((await pull()).added + (await pull()).updated, (await hub.readTable('PeakHistory')).length === 6 ? 0 : NaN); });
  await cut(10e3); await withPeak(slow, async (sent) => { await assert.rejects(pull(), /กำลังทำงานอยู่/); assert.equal(sent.length, 0); });
  // SyncLog can not be written, or not be read: PEAK is not asked. Its last write fails: the days are not covered and it is said so.
  const orig = { append: hub.appendRows, read: hub.readTable, update: hub.updateRow };
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  try {
    hub.appendRows = async (t, r) => { if (t === 'SyncLog') throw new Error('log full'); return orig.append(t, r); };
    await withPeak(slow, async (sent) => { await assert.rejects(pull(), /log full/); assert.equal(sent.length, 0); });
    hub.appendRows = orig.append; hub.readTable = async (t, o) => { if (t === 'SyncLog') throw new Error('log down'); return orig.read(t, o); };
    await withPeak(slow, async (sent) => { await assert.rejects(pull(), /log down/); assert.equal(sent.length, 0); });
    hub.readTable = orig.read; fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
    hub.updateRow = async (t, n, f) => { if (t === 'SyncLog') throw new Error('log stuck'); return orig.update(t, n, f); };
    await withPeak(slow, async () => { await assert.rejects(pull(), /ยังไม่นับว่าดึงครบ.*log stuck/); });
  } finally { Object.assign(hub, { appendRows: orig.append, readTable: orig.read, updateRow: orig.update }); }
  assert.deepEqual((await ph.coverage()).pulled, []); assert.equal((await hub.readTable('PeakHistory')).length, 6);
});

test('meter: past its time nothing more is sent, so the pull can still answer and write its line', async () => {
  const docs = { Invoices: Array.from({ length: 30 }, (_, i) => inv('u' + i, '20260805')) };
  await withPeak(async (path, q) => { if (path === 'Invoices') await new Promise((r) => setTimeout(r, 60)); return live(docs)(path, q); }, async (sent) => {
    const until = Date.now() + 100;
    const { error, calls } = await peak.meter(() => Promise.all(docs.Invoices.map((d) => peak.readInvoices({ code: d.code }))), 500, until);
    assert.equal(error.status, 504); await new Promise((r) => setTimeout(r, 200)); assert.ok(sent.length < 25, String(sent.length)); assert.ok(calls <= sent.length);
    const before = sent.length, late = await peak.meter(() => peak.readInvoices({ code: 'IV-u1' }), 500, Date.now() - 1);
    assert.match(late.error.message, /ใช้เวลาเกิน/); assert.deepEqual([late.calls, sent.length], [0, before]);
  });
});

test('a list cut at the page cap stores nothing, reads no contact, and never counts as a covered month', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  await hub.appendRows('Invoices', [{ ivNo: 'IV-T', issueDate: '10/08/2024', segment: 'B2B', docStatus: 'Active', preVat: 1 }]);
  const range = { from: '2024-08-01', to: '2024-08-31' };
  const lots = (n) => live({ Invoices: Array.from({ length: n }, (_, i) => inv('t' + i, '20240805')) });
  // More pages than allowed, or more documents than one run may read one by one (dry run too: it says so for free).
  for (const [n, dryRun] of [[1200, false], [1200, true], [ph.READ_MAX + 1, false], [ph.READ_MAX + 1, true]]) {
    await withPeak(lots(n), async (sent) => {
      const out = await ph.pull('2024-08-01', '2024-08-31', { dryRun });
      assert.equal(out.truncated, true); assert.equal(out.added, 0); assert.equal(out.read.inv, Math.min(n, 1000)); assert.match(out.message, /สั้นลง/);
      assert.equal(sent.filter((x) => x === 'Invoices/list').length, Math.ceil(Math.min(n, 1000) / 100)); assert.ok(!sent.includes('Contacts') && !sent.includes('Invoices')); assert.equal(out.peakCalls, sent.length);
    });
  }
  assert.equal((await hub.readTable('PeakHistory')).length, 0);
  assert.equal((await hub.readTable('SyncLog')).at(-1).event, 'history_pull_truncated');
  // Coverage: July + 1–10 August are needed for this INV. Pulled in parts, only complete pulls count, day by day.
  const missing = async () => (await ph.coverage(range)).gaps.map((g) => [g.missingMonths, g.first]);
  await hub.log('peakhistory', 'history_pull', '2024-07-01..2024-07-31', '');
  assert.deepEqual(await missing(), [[1, '2024-08']]);
  await hub.appendRows('PeakHistory', [{ kind: 'INV', peakIvId: 'h', ivNo: 'IV-H', issueDate: '02/08/2024', preVat: 1, status: 'Approve' }]);
  await hub.log('peakhistory', 'history_pull', '2024-08-01..2024-08-05', '');
  assert.deepEqual(await missing(), [[1, '2024-08']], 'half a month with documents is still a gap');
  await hub.log('peakhistory', 'history_pull', '2024-08-06..2024-08-31', '');
  assert.deepEqual(await missing(), []);
});

test('a document outside the dates stops the pull with an error, after one page, with the calls spent', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const odd = Array.from({ length: 10 }, (_, i) => inv('o' + i, i === 4 ? '20250101' : '20260805'));
  await withPeak((path, q) => shape.list(path.split('/')[0], path === 'Invoices/list' ? odd : [], Object.fromEntries(q), { onlyDates: false }), async (sent) => {
    await assert.rejects(ph.pull('2026-08-01', '2026-08-31'), (e) => e.status === 409 && /20250101/.test(e.message) && /ใช้โควตา PEAK ไปแล้ว \d+ ครั้ง/.test(e.message));
    assert.equal(sent.filter((x) => x === 'Invoices/list').length, 1); assert.ok(!sent.includes('Invoices'));
  });
  assert.equal((await hub.readTable('PeakHistory')).length, 0);
  assert.equal((await hub.readTable('SyncLog')).at(-1).event, 'history_pull_failed');
});

test('a failed read of the stored history stops the pull before PEAK is asked (no duplicate rows, no quota)', async () => {
  const read = hub.readTable;
  hub.readTable = async (t, o) => { if (t === 'PeakHistory') throw new Error('db down'); return read(t, o); };
  try { await withPeak(() => ({}), async (sent) => { await assert.rejects(ph.pull('2026-08-01', '2026-08-31'), /db down/); assert.equal(sent.length, 0); }); } finally { hub.readTable = read; }
});

test('the same credit note stored twice (same peakCnId) counts once: in the credit, the month, and after a void', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const day = '05/09/2026';
  await hub.appendRows('Invoices', [{ ivNo: 'IV-D', peakIvId: 'pD', issueDate: day, segment: 'B2B', taxId: '0105500000011', preVat: 1000, docStatus: 'Active' }]);
  const cn = { kind: 'CN', peakIvId: 'pD', ivNo: 'IV-D', issueDate: '10/09/2026', preVat: 400, status: 'Approve', peakCnId: 'cD', cnNo: 'CN-D' };
  await hub.appendRows('PeakHistory', [{ kind: 'INV', peakIvId: 'pD', ivNo: 'IV-D', issueDate: day, taxId: '0105500000011', preVat: 1000, status: 'Approve' }, cn, { ...cn, cnNo: 'CN-D (2)' }]);
  await dt.refresh({ range: H2 });
  assert.equal(Number((await byNo()).get('IV-D').creditedPreVat), 400);
  const m = dt.monthly(await dt.inputs(hub), '2026-09');
  assert.equal(m.rows.filter((r) => r.line === 'CN').length, 1); assert.equal(m.totals.net, 600); assert.equal(m.totals.diffVsPeak, 0);
  // Voided in PEAK: the pull updates both copies, so no stale approved copy keeps crediting.
  await withPeak(live({ Invoices: [inv('pD', '20260905', { code: 'IV-D', taxNumber: '0105500000011', preTaxAmount: 1000 })],
    CreditNotes: [{ id: 'cD', code: 'CN-D', issuedDate: '20260910', contactCode: 'C1', preTaxAmount: 400, status: 'Voided', invoiceId: 'pD', invoiceCode: 'IV-D' }] }), async () => { await ph.pull('2026-09-01', '2026-09-30'); });
  assert.deepEqual((await hub.readTable('PeakHistory')).filter((h) => h.kind === 'CN').map((h) => h.status), ['Voided', 'Voided']);
  assert.equal(Number((await byNo()).get('IV-D').creditedPreVat || 0), 0);
});

test('approve: the INV is saved, the request is iv_issued and Sales are told before the deal type runs; its failure is only logged', async () => {
  const { issueInv } = require('../api/invoice-requests');
  const notify = require('../lib/notify');
  const orig = { after: dt.after, chat: notify.chat, read: hub.readTable };
  const seed = async () => {
    fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
    await hub.appendRows('InvoiceRequests', [{ ivRequestId: 'IVR-H', status: 'iv_draft', segment: 'B2B', company: 'บริษัท ก', taxId: '0105500000011', amountPreVat: 1000, amountInclVat: 1070 }]);
    return (await hub.readTable('InvoiceRequests'))[0];
  };
  const arg = { ivNo: 'IV-20261200099', link: 'https://doc.peakaccount.com/x', issueDate: '20/12/2026', peakIvId: 'pH' };
  const steps = [];
  try {
    notify.chat = async () => { steps.push('chat'); };
    dt.after = async (e, inc) => { steps.push(e, inc[0], (await hub.readTable('InvoiceRequests'))[0].status, (await hub.readTable('Invoices')).length); };
    await issueInv(await seed(), arg);
    assert.deepEqual(steps, ['chat', 'approve', 'pH', 'iv_issued', 1]);
    dt.after = orig.after;
    const row = await seed();
    hub.readTable = async (t, o) => { if (t === 'PeakHistory') throw new Error('db down'); return orig.read(t, o); };
    await issueInv(row, arg);
    hub.readTable = orig.read;
    assert.equal((await hub.readTable('InvoiceRequests'))[0].status, 'iv_issued');
    const saved = (await hub.readTable('Invoices'))[0];
    assert.equal(saved.ivNo, arg.ivNo); assert.equal(saved.dealTypeBasis || '', '', 'not guessed as New Logo from an unreadable history');
    assert.ok((await hub.readTable('SyncLog')).some((l) => l.event === 'refresh_failed' && /db down/.test(l.detail)));
  } finally { dt.after = orig.after; notify.chat = orig.chat; hub.readTable = orig.read; }
});

// The calls told when a pull fails (error message and SyncLog) = the requests really sent, and nothing is sent afterwards.
// lag: how long PEAK takes to answer an INV / a credit note list, so each side gets to fail first, or while the other waits.
async function failedPull(answer, lag) {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  let out;
  await withPeak(async (path, q) => { await new Promise((r) => setTimeout(r, lag[path] || 0)); return answer(path, q); }, async (sent) => {
    const error = await ph.pull('2025-02-01', '2025-02-28').then(() => assert.fail('the pull must fail'), (e) => e);
    const atError = sent.length;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sent.length, atError, 'nothing is sent after the error');
    const log = (await hub.readTable('SyncLog')).at(-1);
    out = { error, sent, told: Number(/ไปแล้ว (\d+) ครั้ง/.exec(error.message)[1]), logged: Number(/PEAK (\d+) calls/.exec(log.detail)[1]) };
    assert.equal(log.event, 'history_pull_failed');
    assert.equal(out.told, sent.length, JSON.stringify([out.told, sent])); assert.equal(out.logged, sent.length);
  });
  assert.equal((await hub.readTable('PeakHistory')).length, 0);
  return out;
}
const many = (n) => Array.from({ length: n }, (_, i) => inv('m' + i, '202502' + String(1 + (i % 28)).padStart(2, '0')));
// One list with n documents, 20 a page (so it takes many calls), the other as given.
const long = (path, q, n) => shape.list(path.split('/')[0], many(n), Object.fromEntries(q), { most: 20 });

test('failed pull: one list is out of the dates → the other (500 documents) stops; calls told = calls sent', async (t) => {
  for (const [bad, other] of [['Invoices/list', 'CreditNotes/list'], ['CreditNotes/list', 'Invoices/list']]) for (const lag of [{}, { [bad]: 40, [other]: 5 }, { [bad]: 5, [other]: 40 }]) {
    const { error, sent, told } = await failedPull((path, q) => (path === bad ? shape.list(path.split('/')[0], [inv('out1', '20240105')], Object.fromEntries(q), { onlyDates: false }) : long(path, q, 500)), lag);
    t.diagnostic(`${bad} fails, lag ${JSON.stringify(lag)}: told ${told}, sent ${sent.length}`);
    assert.equal(error.status, 409); assert.match(error.message, /นอกช่วงวันที่มา \(IV-out1 20240105\)/);
    assert.equal(sent.filter((x) => x === bad).length, 1); assert.ok(sent.filter((x) => x === other).length < 10, 'the long list does not run to its end: ' + sent.length);
  }
});

test('failed pull: PEAK answers 429 all the time → both lists stop; calls told = calls sent', async (t) => {
  const limited = () => new Response(JSON.stringify({ policy: 'x', retryAfterSeconds: 0.02 }), { status: 429 });
  for (const lag of [{}, { 'Invoices/list': 15 }, { 'CreditNotes/list': 15 }]) {
    const { error, sent, told } = await failedPull(limited, lag);
    t.diagnostic(`429, lag ${JSON.stringify(lag)}: told ${told}, sent ${sent.length}`);
    assert.match(error.message, /429/); assert.ok(sent.length <= 9, 'token + 4 tries a side at most: ' + sent.length);
  }
  // Only one list is limited: the other, long one stops as well.
  const { sent } = await failedPull((path, q) => (path === 'Invoices/list' ? limited() : long(path, q, 500)), { 'CreditNotes/list': 30 });
  assert.equal(sent.filter((x) => x === 'Invoices/list').length, 4); assert.ok(sent.filter((x) => x === 'CreditNotes/list').length < 10);
});

test('failed pull: PEAK\'s "0 documents" to the wrong question, a document that does not come back, or one that fails: nothing stored, no covered day', async () => {
  const A = { Invoices: many(30) };
  await failedPull((path, q) => (path === 'Invoices/list' ? shape.detail('Invoices', [], { dateStart: '1' }) : live(A)(path, q)), {});
  const gap = await failedPull((path, q) => (path === 'Invoices' && q.get('code') === 'IV-m7' ? { PeakInvoices: { resCode: '200', invoices: [] } } : live(A)(path, q)), {});
  assert.match(gap.error.message, /IV-m7/); assert.ok(!gap.sent.includes('Contacts'));
  const down = await failedPull((path, q) => (path === 'Invoices' && q.get('code') === 'IV-m3' ? { PeakInvoices: { resCode: '500', resDesc: 'down' } } : live(A)(path, q)), {});
  assert.ok(down.sent.filter((x) => x === 'Invoices').length < 30, 'the other documents are not read any more: ' + down.sent.length);
  assert.ok((await ph.coverage()).rows === 0 && !(await hub.readTable('SyncLog')).some((l) => l.event === 'history_pull'));
});

test('pull again: a number used twice, a void, a new date and a draft approved since are followed; the rest is not read again', async () => {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  const d = { Invoices: [inv('a1', '20260805'), inv('b1', '20260806', { code: 'IV-B', status: 'Draft', isVoid: undefined }), inv('b2', '20260806', { code: 'IV-B' }), inv('c1', '20260807'), inv('e1', '20260808'), inv('f1', '20260809', { status: 'Draft' })],
    CreditNotes: [1, 2, 3, 4].map((n) => ({ id: 'n' + n, code: 'CN-' + n, issuedDate: '20260820', contactCode: 'C1', preTaxAmount: n, netAmount: n, invoiceId: 'a1', invoiceCode: 'IV-a1', status: ['Approve', 'Draft', 'Awaiting', 'Voided'][n - 1] })) };
  const byId = async () => new Map((await hub.readTable('PeakHistory')).map((h) => [h.kind === 'INV' ? h.peakIvId : h.peakCnId, h]));
  // The voided first copy of IV-B: PEAK's list leaves it out, and by number it reads "Draft" like the live one did.
  const peakNow = (path, q) => live({ ...d, Invoices: path === 'Invoices/list' ? d.Invoices.filter((x) => x.id !== 'b1') : d.Invoices })(path, q);
  await withPeak(peakNow, async (sent) => {
    const one = await ph.pull('2026-08-01', '2026-08-31');
    let h = await byId();
    assert.deepEqual([...h].map(([id, r]) => `${id} ${r.status}`).sort(), ['a1 Approve', 'b2 Approve', 'c1 Approve', 'e1 Approve', 'f1 Draft', 'n1 Approve', 'n2 Draft', 'n3 Awaiting approval']);
    assert.equal(h.get('n1').peakIvId, 'a1'); assert.equal(one.read.cn, 3);
    // c1 voided, e1 moved to September, f1 and n2 approved.
    d.Invoices[3].status = 'Voided'; d.Invoices[4].issuedDate = '20260901'; d.Invoices[5].status = 'Approve'; d.CreditNotes[1].status = 'Approve'; sent.length = 0;
    const dry = await ph.pull('2026-08-01', '2026-08-31', { dryRun: true });
    assert.deepEqual(dry.toRead, { documents: 5, contacts: 0, contactCodes: [] }); assert.deepEqual([dry.added, dry.updated], [0, 5]);
    const two = await ph.pull('2026-08-01', '2026-08-31');
    h = await byId();
    assert.equal(two.added, 0); assert.equal(h.size, 8);
    assert.equal(h.get('c1').status, 'Voided'); assert.equal(h.get('e1').issueDate, '01/09/2026'); assert.equal(h.get('e1').status, 'Approve'); assert.equal(h.get('f1').status, 'Approve'); assert.equal(h.get('n2').status, 'Approve');
    assert.equal(sent.filter((x) => x === 'Invoices').length, 3, 'c1, e1 and f1 only'); assert.equal(sent.filter((x) => x === 'CreditNotes').length, 2, 'n2 and n3 (not approved yet)');
    // September finds e1 as it is stored; a deleted credit note (PEAK has none) stops counting.
    sent.length = 0; assert.deepEqual((await ph.pull('2026-09-01', '2026-09-30')).toRead, { documents: 0, contacts: 0 });
    d.CreditNotes.splice(0, 1); await ph.pull('2026-08-01', '2026-08-31');
    const n1 = (await byId()).get('n1'); assert.equal(n1.status, 'Voided'); assert.equal(n1.peakIvId, 'a1'); assert.equal(n1.issueDate, '20/08/2026');
  });
});

// Two INVs of one customer: V1 (05/08) then V2 (05/10). V2 is Recurring/Expansion only while V1 counts.
const V1 = { ivNo: 'IV-20260800101', peakIvId: 'v1', issueDate: '05/08/2026', segment: 'B2B', docStatus: 'Active', preVat: 10000, taxId: '0105500000999', clientCode: 'CV', company: 'ลูกค้า V', qtNo: 'QO-V1', ivRequestId: 'IVR-V1', creditTermDays: 30, whtRate: '0' };
const V2 = { ...V1, ivNo: 'IV-20261000102', peakIvId: 'v2', issueDate: '05/10/2026', preVat: 20000, qtNo: 'QO-V2', ivRequestId: 'IVR-V2' };
const pkV = (o = {}) => ({ id: 'v1', code: V1.ivNo, status: 'Approve', isVoid: 0, contactCode: 'CV', issuedDate: '20260805', dueDate: '20260904', preTaxAmount: 10000, netAmount: 10700, ...o });
const VOID = { status: 'Voided', isVoid: 1 };
const peakOf = (docs) => (path, q) => (path === 'Invoices' ? { PeakInvoices: { resCode: '200', invoices: docs.filter((d) => (q.get('id') ? d.id === q.get('id') : d.code === q.get('code'))) } } : { PeakContacts: { resCode: '200', contacts: [] } });
async function seedV(extra = []) {
  fs.writeFileSync(process.env.HUB_MOCK_FILE, '{}');
  await hub.appendRows('Invoices', clone([V1, V2, ...extra]));
  await hub.appendRows('InvoiceRequests', [{ ivRequestId: 'IVR-V1', status: 'iv_issued', peakIvNo: V1.ivNo, peakIvId: 'v1', amountPreVat: 10000 }]);
  await hub.appendRows('EditRequests', [{ editId: 'ED-1', status: 'new', docType: 'INV', docNo: V1.ivNo, refId: 'IVR-V1', company: 'ลูกค้า V', requestedBy: 'bee@globish.co.th' }]);
  await dt.refresh({ range: H2 });
  assert.equal((await byNo()).get(V2.ivNo).dealType, dt.REC); assert.equal((await logRows()).length, 0);
}

test('INV cancelled through an edit request (replaced, or "ask again"): the next deal is New Logo at once, last and logged; the void webhook adds nothing', async () => {
  const handler = require('../api/invoice-requests'), notify = require('../lib/notify'), { sign } = require('../lib/session');
  const was = { secret: process.env.AUTH_SECRET, owners: process.env.OWNER_EMAILS }, orig = { chat: notify.chat, after: dt.after };
  Object.assign(process.env, { AUTH_SECRET: 'unit-secret-unit-secret-unit-secret-1234', OWNER_EMAILS: 'admin@globish.co.th' });
  const patch = async (body) => {
    const out = {}; const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(o) { out.body = o; return res; } };
    await handler({ method: 'PATCH', query: {}, headers: { cookie: 'gc_session=' + sign({ email: 'admin@globish.co.th', name: 'a', exp: Date.now() + 6e4 }), host: 'localhost', origin: 'http://localhost', 'x-forwarded-proto': 'http' }, body }, res);
    return out;
  };
  const steps = [];
  notify.chat = async () => { steps.push('chat'); };
  dt.after = async (...a) => { steps.push('after', (await hub.readTable('EditRequests'))[0].status, (await hub.readTable('InvoiceRequests'))[0].status); return orig.after(...a); };
  try {
    const V9 = { ...V1, ivNo: 'IV-20261100900', peakIvId: 'v9', issueDate: '20/11/2026', preVat: 10000, qtNo: 'QO-V9', ivRequestId: 'IVR-V9' };
    for (const how of [{ voidReissue: true }, { replacedBy: V9.ivNo }]) {
      await seedV([V9]); steps.length = 0;
      const docs = [pkV(VOID)];
      await withPeak(peakOf(docs), async () => {
        const out = await patch({ action: 'edit_done', editId: 'ED-1', ...how });
        assert.equal(out.status, 200, JSON.stringify(out.body));
        assert.deepEqual(steps, ['chat', 'after', 'done', 'iv_void'], 'the deal type runs after everything is saved and Sales are told');
        const rows = await byNo(), log = await logRows();
        assert.equal(rows.get(V1.ivNo).docStatus, how.replacedBy ? 'Replaced' : 'Cancelled');
        assert.equal(rows.get(V2.ivNo).dealType, dt.NEW); assert.equal(rows.get(V2.ivNo).priorIvNo, '');
        assert.deepEqual(log.map((l) => [l.ivNo, l.previousDealType, l.dealType, l.reason, l.trigger]), [[V2.ivNo, dt.REC, dt.NEW, 'void:v1', 'void']]);
        await require('../lib/peaksync').syncInvoice(docs[0]); // what the void webhook does, later
        assert.equal((await byNo()).get(V2.ivNo).dealType, dt.NEW); assert.equal((await logRows()).length, 1);
      });
    }
    // The deal type step failing never fails the request.
    await seedV(); const read = hub.readTable;
    hub.readTable = async (t, o) => { if (t === 'PeakHistory') throw new Error('db down'); return read(t, o); };
    try { await withPeak(peakOf([pkV(VOID)]), async () => { assert.equal((await patch({ action: 'edit_done', editId: 'ED-1', voidReissue: true })).status, 200); }); } finally { hub.readTable = read; }
    assert.equal((await hub.readTable('EditRequests'))[0].status, 'done');
    assert.ok((await hub.readTable('SyncLog')).some((l) => l.event === 'refresh_failed'));
  } finally {
    notify.chat = orig.chat; dt.after = orig.after;
    for (const [k, v] of [['AUTH_SECRET', was.secret], ['OWNER_EMAILS', was.owners]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('INV issued again in PEAK under the same number, date and amount: after "update from PEAK" the next deal is Recurring/Expansion again, logged once', async () => {
  const { refreshFromPeak } = require('../api/invoice-requests');
  await seedV();
  const docs = [pkV(VOID)];
  await withPeak(peakOf(docs), async () => {
    await refreshFromPeak(V1.ivNo); // the void
    assert.equal((await byNo()).get(V2.ivNo).dealType, dt.NEW);
    docs.push(pkV({ id: 'v1b' }));
    const out = await refreshFromPeak(V1.ivNo);
    assert.ok(out.changes.some((c) => /ออกใหม่ใน PEAK เลขเดิม/.test(c))); assert.deepEqual(Object.keys(out), ['changes', 'status']);
    const rows = await byNo();
    assert.deepEqual([rows.get(V1.ivNo).docStatus, rows.get(V1.ivNo).peakIvId], ['Active', 'v1b']);
    assert.equal(rows.get(V2.ivNo).dealType, dt.REC); assert.equal(rows.get(V2.ivNo).priorIvNo, V1.ivNo);
    await refreshFromPeak(V1.ivNo); // pressed again: nothing moves
    assert.deepEqual((await logRows()).map((l) => [l.ivNo, l.dealType, l.reason, l.trigger]), [[V2.ivNo, dt.NEW, 'void:v1', 'void'], [V2.ivNo, dt.REC, 'prior-added:v1b', 'reissue']]);
  });
});
