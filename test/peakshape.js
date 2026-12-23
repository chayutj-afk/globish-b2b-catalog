// How the live PEAK API answers its INV / credit note reads (checked 23/12/2026), for the fakes in the tests: the
// date-range list (/Invoices/list) gives rows with no id, status, pre-VAT or reference; the full document comes from
// /Invoices?code= or ?id=, and a credit note comes inside the INV it credits. /Invoices with dates finds nothing.
const crypto = require('crypto');
const { linkNo } = require('../lib/peak');
const BOX = { Invoices: ['PeakInvoices', 'invoices', 'totalInvoice'], CreditNotes: ['PeakCreditNotes', 'creditNotes', 'totalCreditNote'] };
const isVoid = (d) => Number(d.isVoid) === 1 || /void/i.test(d.status || '');
const day = (d) => String(d.issuedDate || '').replace(/-/g, '').slice(0, 8);
const docNo = (id) => String(parseInt(crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 11), 16)); // one number per document id
function link(d) {
  if (linkNo(d.documentLink)) return d.documentLink;
  const u = d.documentLink || 'https://doc.peakaccount.com/?emi=MQ==';
  return `${u}${u.includes('?') ? '&' : '?'}eti=${encodeURIComponent(Buffer.from(docNo(d.id)).toString('base64'))}&etti=Mg==`;
}
const row = (d) => ({ id: null, code: d.code, issuedDate: day(d), dueDate: d.dueDate || null, contactId: null, contactCode: d.contactCode, status: null, preTaxAmount: null, vatAmount: null,
  netAmount: d.netAmount ?? d.preTaxAmount, documentLink: link(d), remark: null, products: [], resCode: '200' });
// q: the query as a plain object. most: rows per page, whatever is asked for. onlyDates: false = PEAK ignoring the dates.
function list(kind, docs, q, { most = 100, onlyDates = true } = {}) {
  const [box, name, total] = BOX[kind];
  const st = Number(q.status) || 0;
  const hit = docs.filter((d) => (!onlyDates || (day(d) >= q.dateStart && day(d) <= q.dateEnd))
    && (st === 8 ? isVoid(d) : !isVoid(d) && (st === 1 ? /draft/i.test(d.status) : st === 2 ? /await/i.test(d.status) : true)));
  const size = Math.min(Number(q.limit) || 10, most), p = Math.max(1, Number(q.page) || 1);
  return { [box]: { [name]: hit.slice((p - 1) * size, p * size).map(row), [total]: hit.length, resCode: '200' } };
}
function detail(kind, docs, q) {
  const [box, name, total] = BOX[kind];
  const hit = q.dateStart ? [] : docs.filter((d) => (q.id ? d.id === q.id : q.code ? d.code === q.code : q.reference ? d.reference === q.reference || d.referenceCode === q.reference : true));
  const cn = (d) => ({ transactionId: d.invoiceId, transactionCode: d.invoiceCode, transactionType: 102, transactions: { id: d.id, code: d.code, issuedDate: day(d), documentLink: link(d), resCode: '200' },
    preTaxAmount: d.preTaxAmount, netAmount: d.netAmount, vatAmount: d.vatAmount, resCode: '200' });
  return { [box]: { [name]: hit.map((d) => (kind === 'CreditNotes' ? cn(d) : { ...d, documentLink: link(d) })), [total]: null, resCode: '200' } };
}
module.exports = { list, detail, link, docNo };
