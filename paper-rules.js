// Same rules in the two browser views and in the API.
const PaperRules = (() => {
  const clean = s => String(s || '').trim();
  const key = s => clean(s).toUpperCase().replace(/[-\s]/g,'');
  const waitingLabel = 'รอ Sales ยืนยันผู้รับและที่อยู่';
  function matches(q, fields, numbers) {
    const term = clean(q).toLowerCase(), token = key(term);
    return !term || fields.some(x => clean(x).toLowerCase().includes(term)) ||
      !!token && numbers.some(x => key(x).includes(token));
  }
  function number(s,rt) {
    const legacy = clean(s).toUpperCase();
    if (rt !== false && /^\d{4}(?:0[1-9]|1[012])[A-Z]\d{5}$/.test(legacy)) return legacy;
    const m = /^(IV|RT)-?(\d{4}(?:0[1-9]|1[012])\d{5})$/.exec(clean(s).toUpperCase());
    return m && (rt == null || (m[1] === 'RT') === rt) ? m[1]+'-'+m[2] : '';
  }
  function destination(row,rt) {
    const parts = clean(row.deliveryAddress).split(' · ');
    const recipient = clean(rt ? (parts.length>1 ? parts.shift() : '') : row.originalRecipient);
    const address = clean(rt ? parts.join(' · ') : row.originalAddress);
    const pending = /^รอ$|รอ(?:sales|เซล|จัดส่ง|ผู้รับ|ลูกค้า|ที่อยู่|แจ้ง|ยืนยัน|ข้อมูล|ระบุ|สรุป|อัปเดต)|แจ้ง(?:อีก|ทีหลัง|ภายหลัง)|ยังไม่|ไม่(?:มี|ทราบ|ระบุ)|ภายหลัง|^(-+|tbd|pending|unknown|n\/?a|test|null|none|xxx+)$/i;
    const valid = x => !pending.test(x.replace(/[\s\u200b-\u200d]/g,''));
    const ready = /[a-zก-ฮ]/i.test(recipient) && valid(recipient) && valid(address) &&
      address.length >= 8 && /[a-zก-ฮ]/i.test(address) && /[0-9๐-๙]/.test(address);
    return {recipient:valid(recipient)?recipient:'', address:valid(address)?address:'', ready};
  }
  function validReceipt(recipient,address) {
    return !recipient.includes('·') && recipient.length <= 120 && address.length <= 500 &&
      recipient.length + address.length <= 597 && destination({originalRecipient:recipient,originalAddress:address},false).ready;
  }
  return {key,number,destination,validReceipt,matches,waitingLabel};
})();
if (typeof module !== 'undefined') module.exports = PaperRules;
