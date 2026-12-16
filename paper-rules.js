// Same rules in the two browser views and in the API.
const PaperRules = (() => {
  const clean = s => String(s || '').trim();
  const key = s => clean(s).toUpperCase().replace(/[-\s]/g,'');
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
    const pending = /รอ(?:ลูกค้า|ที่อยู่|แจ้ง|ยืนยัน|ข้อมูล|ระบุ|สรุป|อัปเดต)|แจ้ง(?:อีก|ทีหลัง|ภายหลัง)|ยังไม่|ไม่(?:มี|ทราบ|ระบุ)|ภายหลัง|^(-+|tbd|pending|unknown|n\/?a|test|null|none|xxx+)$/i;
    const valid = x => !pending.test(x.replace(/\s/g,''));
    const ready = /[a-zก-ฮ]/i.test(recipient) && valid(recipient) && valid(address) &&
      address.length >= 8 && /[a-zก-ฮ]/i.test(address) && /[0-9๐-๙]/.test(address);
    return {recipient,address,ready};
  }
  return {key,number,destination};
})();
if (typeof module !== 'undefined') module.exports = PaperRules;
