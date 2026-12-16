// Shared by Catalog, Request QT and server pricing. Keep package IDs for CRM.
const QuoteFees = (() => {
  const rates = Object.freeze({ ws_nn: 2000, ws_na: 5000, ws_area: 1000, bgc_nn: 500, bgc_na: 1000, bgc_area: 800 });
  function calculate(pkg, item, vf = 1, cfg = rates) {
    const ws = pkg.hero === 'Workshop';
    const enabled = ws || pkg.hero === 'Business Group Class';
    const intl = enabled ? item.intl : '0';
    const coach = intl === 'nn' ? 'Non-Native' : intl === 'na' ? 'Native' : pkg.coach;
    const fees = [];
    function add(type, label, qty, rate) {
      const unitPrice = Math.round(rate * vf * 100) / 100;
      fees.push({ type, label, qty, unitPrice, amount: qty * unitPrice });
    }
    if (intl === 'nn' || intl === 'na') {
      add('coach', coach + ' Coach', ws ? item.classes : item.students, cfg[(ws ? 'ws_' : 'bgc_') + intl]);
    }
    if (enabled && item.loc === 'out' && /onsite|hybrid/i.test(pkg.supp)) {
      add('travel', 'ค่าเดินทาง', ws ? item.classes : 1, ws ? cfg.ws_area : cfg.bgc_area);
    }
    // Only the coach segment changes. Key.S describes one class, independent of order quantity.
    const keyHS = ws && pkg.keyHS && (intl === 'nn' || intl === 'na')
      ? pkg.keyHS.replace(/-Thai\//, '-' + coach + '/') : pkg.keyHS;
    return { coach, keyHS, fees, total: fees.reduce((sum, fee) => sum + fee.amount, 0) };
  }
  function conflict(items, types) {
    return items.some(i => i.kind === 'surcharge' && types.includes(i.type) &&
      !(i.forCustom === true && items.some(x => x.kind === 'keyhs' && x.keyHS)));
  }
  const warning = 'มีค่าโค้ชหรือค่าเดินทางอัตโนมัติแล้ว กรุณาลบค่าเพิ่มซ้ำ หรือระบุว่าเป็นของ Customized Package';
  return { rates, calculate, conflict, warning };
})();
if (typeof module !== 'undefined') module.exports = QuoteFees;
