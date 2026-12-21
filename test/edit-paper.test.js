const test=require('node:test'), assert=require('node:assert/strict');
const html=require('node:fs').readFileSync(require.resolve('../request.html'),'utf8');
const e={docType:'INV',docNo:'IV-20261200101',requestedBy:'s',status:'done'};
function next(rows,ivs=[],perms=['request']){
 const src=html.slice(html.indexOf('function editPaper('),html.indexOf('function nextEdit('));
 return require('node:vm').runInNewContext(src+';editPaper(EDITS[0])',{EDITS:rows,IVS:ivs,ME:{email:'s'},canDo:p=>perms.includes(p),PaperRules:require('../paper-rules')});
}
const b='IV-20261200102',c='IV-20261200103',ab={...e,newDocNo:b},bc={...e,docNo:b,newDocNo:c};
test('edit paper follows visible history irrespective of order',()=>{
 assert.equal(next([e]),e.docNo);assert.equal(next([ab]),b);assert.equal(next([e,bc,ab]),c);
});
test('edit paper excludes unsettled, other kinds and unauthorized users',()=>{
 for(const d of [{status:'new'},{status:'rejected'},{docType:'RT'},{docType:'QT'},{requestedBy:'other'}]) assert.equal(next([{...e,...d}]),'');
 assert.equal(next([e],[],['team_view']),'');
 assert.equal(next([e],[{peakIvNo:e.docNo,status:'iv_issued',requestedBy:'other'}]),'');
});
test('edit paper never guesses across void, conflicts, cycles or stale refs',()=>{
 for(const rows of [[ab,{...e,newDocNo:c}],[ab,{...bc,newDocNo:e.docNo}],[ab,{...bc,status:'new'}],[{...e,newDocNo:'?'}],[{...e,accountNote:'ยกเลิก IV-20261200101 แล้ว ขอ INV ใหม่จาก QT เดิมได้เลย'}]])assert.equal(next(rows),'');
 assert.equal(next([ab],[{peakIvNo:b,status:'iv_void'}]),'');
 assert.equal(next([{...ab,refId:'x'}],[{ivRequestId:'x',peakIvNo:c,status:'iv_issued',requestedBy:'s'}]),'');
 assert.equal(next([ab],[{peakIvNo:e.docNo,status:'iv_void'}]),b);
});
test('edit paper rejects conflicting live originals and wrong document prefixes',()=>{
 assert.equal(next([ab],[{peakIvNo:e.docNo,status:'iv_issued',requestedBy:'s'}]),'');
 assert.equal(next([{...ab,newDocNo:'RT-20261200102'}]),'');
 assert.equal(next([e],[],['approve']),e.docNo);
});
