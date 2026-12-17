const {test}=require('node:test');
const assert=require('node:assert/strict');
const rules=require('../paper-rules'),hub=require('../lib/hub'),users=require('../lib/users');
const actor={email:'accounting@example.invalid',perms:['approve']};
users.requireUser=async()=>actor;
const handler=require('../api/invoice-requests');
async function patch(body){
 let code;
 await handler({method:'PATCH',headers:{origin:'http://localhost',host:'localhost'},body},
 {setHeader(){},status(n){code=n;return this},json(){}});
 return code;
}
test('full document numbers only, legacy RT, optional dash and correct kind',()=>{
 assert.equal(rules.number(' rt20261200005 ',true),'RT-20261200005');
 assert.equal(rules.number('202611A00020',true),'202611A00020');
 assert.equal(rules.key('IV-20261200005'),rules.key('iv20261200005'));
 for(const bad of ['Demo Company','ABC123','RT-001','RT-20261300001','IV-20261200001']) assert.equal(rules.number(bad,true),'');
});
test('cannot request PEAK check for an existing unfiltered document or malformed number',async()=>{
 hub.readTable=async t=>t==='ReceiptRequests'?[{status:'issued',peakRtNo:'RT-20261200005',rtRequestId:'R'}]:[];
 assert.equal(await patch({action:'paper_lookup',rt:true,no:'RT20261200005'}),409);
 assert.equal(await patch({action:'paper_lookup',rt:true,no:'Demo123'}),400);
});
test('receipt shipping guard blocks placeholders, incomplete and changed destinations, allows one confirmed delivery',async()=>{
 const row={status:'issued',rtRequestId:'R',peakRtNo:'RT-20261200005',sentStatus:'waiting'};
 let updates=0;
 hub.readTable=async()=>[row];hub.log=async()=>{};
 hub.updateRow=async(t,i,f)=>{updates++;Object.assign(row,f)};
 const body={action:'rt_sent',rtRequestId:'R',confirmNo:row.peakRtNo};
 for(const adr of ['','รอลูกค้าแจ้งอีกที','Demo A · รอลูกค้าแจ้งอีกที 123','10 Demo Road']){
  row.deliveryAddress=adr;assert.equal(await patch({...body,confirmAddress:adr}),409);
 }
 row.deliveryAddress='Demo B · 22 Test Road';
 assert.equal(await patch({...body,confirmAddress:'Demo A · 10 Demo Road'}),409);
 assert.equal(updates,0);
 body.confirmAddress=row.deliveryAddress;
 assert.equal(await patch(body),200);assert.equal(await patch(body),409);
 assert.equal(updates,1);
});
test('invoice dispatch must have real recipient and address even with matching confirmation',async()=>{
 hub.readTable=async()=>[{ivRequestId:'I',peakIvNo:'IV-20261200001',status:'iv_issued',originalStatus:'requested',originalRecipient:'QA',originalAddress:'รอแจ้ง 123'}];
 assert.equal(await patch({action:'original_sent',ivRequestId:'I',confirmNo:'IV-20261200001',confirmAddress:'QA · รอแจ้ง 123'}),409);
});
test('new Sales fixture: held, access, validation, repeat confirmation writes once',async()=>{
 actor.perms=['request'];
 const row={requestedBy:'other@example.invalid',rtRequestId:'R',peakRtNo:'RT-20261200003',sentStatus:'waiting',status:'issued',deliveryAddress:'รอลูกค้าแจ้งอีกที'};
 let updates=0,logs=0;
 hub.readTable=async t=>t==='ReceiptRequests'?[row]:[];
 hub.log=async()=>{logs++};
 hub.updateRow=async(t,i,f)=>{updates++;Object.assign(row,f)};
 const body={action:'rt_original',rtRequestId:'R',recipient:'Demo',address:'22 Test Street 10200'};
 assert.equal(await patch(body),404);
 row.requestedBy=actor.email;
 const state=()=>{const [doc]=require('../lib/originals').collect([],[row],[],()=>true,actor,new Date());return doc.held?'held':doc.status;};
 assert.equal(state(),'held');
 for(const value of ['','รอลูกค้าแจ้งอีกที 123','รอ Sales ยืนยันผู้รับและที่อยู่','รอแจ้ง 10200']){
   for(const field of ['recipient','address']) assert.equal(await patch({...body,[field]:value}),400);
 }
 assert.equal(rules.destination(row,true).address,'');
 assert.equal(row.deliveryAddress,'รอลูกค้าแจ้งอีกที');
 assert.equal(updates,0);
 assert.equal(await patch(body),200);
 assert.equal(state(),'waiting');
 assert.equal(await patch(body),200);
 assert.equal(updates,1);assert.equal(logs,1);
 assert.deepEqual(rules.destination(row,true),{recipient:body.recipient,address:body.address,ready:true});
});
test('IV and RT optional dash both ways and normal company search',()=>{
 for(const prefix of ['IV','RT']){
  const ids=[1,2,3,4].map(n=>prefix+'-2026120000'+n);
  for(const q of [ids[2],rules.key(ids[2])]) for(const list of [ids,ids.map(rules.key)])
   assert.deepEqual(list.filter(id=>rules.matches(q,['Demo Company'],[id])),[list[2]]);
 }
 assert.ok(rules.matches('demo co',['Demo Company'],[]));
});
