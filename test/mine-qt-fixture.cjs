// Demo QT requests for the status filter in "คำขอของฉัน" (option value → expected rows):
//   ''      ทุกคำขอ                 all 6
//   ready   QT พร้อมส่งลูกค้า          QTM-READY
//   left    ยังขอ INV ได้              QTM-READY, QTM-LEFT
//   full    ขอ INV ครบยอดแล้ว          QTM-FULL
//   wait    ยังไม่มี QT / รออนุมัติ      QTM-WAIT, QTM-DRAFT
// QTM-REJ (rejected) shows only under ทุกคำขอ. Its reason is in peakNote, as the reject action saves it
// ("<reason> — <who>"); note stays the sales note to accounting, which rebuild copies back into the form. Made-up data, loaded only with --mine-qt.
const QTS=[
 ['QTM-READY','qt_approved','QO-20261200201',10000],
 ['QTM-LEFT','iv_requested','QO-20261200202',20000],
 ['QTM-FULL','iv_issued','QO-20261200203',30000],
 ['QTM-WAIT','new','',40000],
 ['QTM-DRAFT','qt_draft','QO-20261200205',50000],
 ['QTM-REJ','rejected','',60000],
];
// Pre-VAT amount already invoiced per QT (left: 5,000 of 20,000; full: all 30,000).
const INVOICED={'QTM-LEFT':5000,'QTM-FULL':30000};
module.exports=async(hub,base)=>{
 await hub.appendRows('Requests',QTS.map(([requestId,status,peakQtNo,total],i)=>({...base,requestId,status,peakQtNo,
  company:'Demo QT '+requestId.slice(4),segment:'B2B',vatMode:'excl',totalPreVat:total,
  createdAt:`13/12/2026 1${i}:00`,updatedAt:`13/12/2026 1${i}:00`,note:'',peakNote:status==='rejected'?'Demo reject reason — Demo accountant':''})));
 await hub.appendRows('RequestLines',QTS.map(([requestId,,,total])=>({requestId,line:1,role:'hero',packageId:'PVTK-03-18-GB',qty:1,unitPrice:total,description:'Demo line'})));
 await hub.appendRows('InvoiceRequests',Object.entries(INVOICED).map(([requestId,amount],i)=>({...base,ivRequestId:'IVR-QTM-'+i,requestId,
  qtNo:QTS.find(q=>q[0]===requestId)[2],company:'Demo QT '+requestId.slice(4),status:'iv_issued',peakIvNo:'IV-2026120020'+(i+1),amountPreVat:amount})));
};
module.exports.QTS=QTS;
module.exports.INVOICED=INVOICED;
