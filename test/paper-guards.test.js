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
