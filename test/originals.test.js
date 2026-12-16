const {test,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const hub=require('../lib/hub'), peak=require('../lib/peak'), paper=require('../lib/originals');
const sales={email:'a@example.invalid',perms:['request']}, op={email:'b@example.invalid',perms:['approve']};
const iv={status:'iv_issued',ivRequestId:'I1',peakIvNo:'IV-20261200001',requestedBy:sales.email};
const rt={status:'issued',rtRequestId:'R1',peakRtNo:'RT-20261200001',requestedBy:sales.email,refDoc:'IV-20261200001'};
const lookup={action:'paper_lookup',rt:true,no:' rt-20261200001 '};
let db;
beforeEach(()=>{
  db={SyncLog:[],InvoiceRequests:[],ReceiptRequests:[]};
  hub.sheetDateTime=()=> '16/12/2026 09:00';
  hub.readTable=async t=>db[t];
  hub.appendRows=async(t,rows)=>{assert.equal(t,'SyncLog');db[t].push(...rows)};
  require('../lib/notify').chat=async()=>true;
  peak.mode=()=> 'off';
});
test('only issued and visible, independent invoice and receipt, digital delivery is not post',async()=>{
  db.InvoiceRequests=[iv,{...iv,peakIvNo:'IV-002',requestedBy:op.email},{...iv,peakIvNo:'IV-003',status:'new'}];
  db.ReceiptRequests=[{...rt,sentStatus:'sent',deliveryChannel:'ส่งอีเมลลูกค้า'}];
  const docs=await paper.list(sales);
  assert.deepEqual(docs.map(d=>d.no),['RT-20261200001','IV-20261200001']);
  assert.equal(docs[0].status,'new');
  assert.equal(paper.state({sentStatus:'sent',deliveryChannel:'ส่งตัวจริงตามที่อยู่'},true),'sent');
  await assert.rejects(paper.list({perms:[]}),{status:403});
});
test('follow keeps one shipping job and original request date',async()=>{
  db.InvoiceRequests=[iv,{...iv,originalStatus:'requested',originalRecipient:'QA',originalAddress:'19 Demo Road',originalRequestedAt:'12/12/2026 22:00'}];
  const follow={id:'I1',action:'paper_follow'};
  await paper.follow(sales,follow);
  await assert.rejects(paper.follow(sales,follow));
  const docs=await paper.list(op);
  assert.equal(docs.length,1);assert.equal(docs[0].days,4);
});
test('incident requires accounting resolution and no resend',async()=>{
  db.InvoiceRequests=[{...iv,originalStatus:'sent',trackingNo:'X'}];
  const b={id:'I1',action:'paper_missing'};
  await paper.follow(sales,b);await assert.rejects(paper.follow(sales,b));
  const resolve={...b,action:'paper_resolved',note:'checked'};
  await assert.rejects(paper.follow(sales,resolve));
  await paper.follow(op,resolve);
  const [doc]=await paper.list(sales);
  assert.equal(doc.review,false);assert.equal(doc.status,'sent');assert.equal(doc.history.at(-1).note,'checked');
});
test('missing receipt, exact read-only PEAK check by accounting, answer visible to reporter only',async()=>{
  await paper.follow(sales,lookup);
  await assert.rejects(paper.follow(sales,lookup));
  assert.deepEqual(await paper.list({...sales,email:'other@example.invalid'}),[]);
  const [{id}]=await paper.list(op);
  const b={id,action:'paper_check'};
  await assert.rejects(paper.follow(sales,b));await assert.rejects(paper.follow(op,b));
  peak.mode=()=> 'prod';
  for(const [code,isVoid,expected] of [['RT-002',0,/ไม่พบ/],['RT-20261200001',1,/ห้าม/],['RT-20261200001',0,/พบเอกสารอนุมัติ/]]){
    peak.findReceiptByCode=async no=>{assert.equal(no,'RT-20261200001');return {code,isVoid,status:'approved'}};
    assert.match((await paper.follow(op,b)).check,expected);
  }
  await paper.follow(op,{id,action:'paper_answer',note:'check number'});
  assert.equal((await paper.list(sales))[0].answer,'check number');
  assert.equal(db.ReceiptRequests.length,0);
});
test('import links to real invoice only for matching owner, preserving history',async()=>{
  const b={...lookup,no:'IV-20261200001',rt:false};
  await paper.follow(sales,b);
  db.InvoiceRequests=[{...iv,requestedBy:op.email}];
  assert.equal((await paper.list(op)).length,2);
  assert.equal((await paper.list(sales))[0].lookup,true);
  db.InvoiceRequests=[iv];
  const docs=await paper.list(sales);
  assert.equal(docs.length,1);assert.equal(docs[0].id,'I1');
  assert.equal(docs[0].history[0].event,'paper_lookup');
  await assert.rejects(paper.follow(sales,b));
});
