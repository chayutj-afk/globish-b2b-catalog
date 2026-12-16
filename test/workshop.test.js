const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const pricing = require('../lib/pricing');
const peak = require('../lib/peak');
const QuoteFees = require('../quote-fees');
const catalog = fs.readFileSync('2026B2BStandardCatalog.html', 'utf8');
const request = fs.readFileSync('request.html', 'utf8');
const section = (html, name) => {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0);
  return html.slice(start, html.indexOf('\n}', start) + 2);
};
test('browser scripts parse and load shared pricing', () => {
  for (const html of [catalog, request]) {
    assert.ok(html.includes('src="/quote-fees.js?v=2"'));
    for (const [, code] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(code);
  }
});

for (const [mode, unit] of [['OS', 28000], ['OL', 20000]]) {
  for (const [intl, extra, label] of [['0', 0, 'โค้ชไทย'], ['nn', 2000, 'Non-Native Coach'], ['na', 5000, 'Native Coach']]) {
    test('Workshop ' + mode + ' ' + intl + ' catalog → cart → draft', () => {
      const packageId = 'WS' + mode + '-NULL-01-TH';
      const ctx = { PKGS: pricing.packages(), ST: { pkgId: packageId }, QuoteFees, SURCHARGE_CFG: QuoteFees.rates,
        document: { getElementById: id => ({ value: ({ 'intl-sel': intl, 'loc-sel': 'out', 'class-input': '2' })[id] }) },
        renderBandBar() {}, renderResult() {}, fmt: String, getPrice: pricing.getPrice,
        kindOf: () => 'catalog', catVf: () => 1, rnd2: Number, toNum: Number, disc: Number,
        KINDS: { B2B: ['catalog'] }, $: () => ({ value: 'B2B' }) };
      const calc = vm.runInNewContext(section(catalog, 'getPkgFormat') + section(catalog, 'calc') + '; calc(); LAST_CALC', ctx);
      const expected = (unit + extra + (mode === 'OS' ? 1000 : 0)) * 2;
      assert.equal(calc.total, expected);
      const region = { '0': 'Thai', nn: 'Non-Native', na: 'Native' }[intl];
      const key = 'Workshop ' + (mode === 'OS' ? 'Onsite' : 'Online') + '-1-0-' + region + '/1-0-0-0-0-0-0-0-0-0-0-0-0-HERO-0-0';
      assert.equal(calc.keyHS, key);
      let copied;
      vm.runInNewContext(section(catalog, 'copyHS') + '; copyHS()', {
        document: { getElementById: () => ({ textContent: calc.keyHS }) },
        navigator: { clipboard: { writeText: async text => { copied = text; } } }, toast() {},
      });
      assert.equal(copied, key);
      const cart = vm.runInNewContext(section(request, 'lineCalc') + '; lineCalc', ctx);
      const item = { ...calc, packageId, students: calc.n, classes: 2, discount: 3000 };
      assert.equal(cart(item).lt, expected - 3000);
      const result = pricing.priceItem({ ...item, keyHS: 'ignored' });
      assert.ok(result.lines.every(line => line.keyHS === key && line.packageId === packageId));
      assert.equal(pricing.findPackage(packageId).keyHS, key.replace('-' + region + '/', '-Thai/'));
      if (intl === 'nn') assert.match(pricing.describeKeyHS(key), /Non-Native/);
      assert.equal(result.total, cart(item).lt);
      const q = peak.buildQuotation({ wantedQtDate: '2026-12-16' }, result.lines, () => 'TEST').body.PeakQuotations.quotations[0];
      assert.ok(q.products[0].description.includes(label));
      if (extra) assert.doesNotMatch(q.products[0].description, /โค้ชไทย|Thai/);
      item.classes = 3;
      assert.equal(cart(item).lt, pricing.priceItem(item).total);
    });
  }
}
test('discount and duplicate protection including mixed custom orders', () => {
  const item = { packageId: 'WSOS-NULL-01-TH', students: 5, classes: 2, intl: 'nn', discount: 3000 };
  assert.equal(pricing.priceItem(item).total, 57000);
  const fee = { kind: 'surcharge', type: 'coach' };
  assert.ok(QuoteFees.conflict([item, fee], ['coach']));
  assert.ok(!QuoteFees.conflict([item, fee], ['travel']));
  assert.ok(!QuoteFees.conflict([item, { ...fee, forCustom: true }, { kind: 'keyhs', keyHS: 'custom' }], ['coach']));
});
