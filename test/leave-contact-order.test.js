const test = require('node:test');
const assert = require('node:assert/strict');
const html = require('node:fs').readFileSync(require.resolve('../request.html'),'utf8');
const start = html.indexOf('const QT_FIELDS =');
const guard = html.slice(start,html.indexOf("document.addEventListener('click'",start));
for(const [id,value] of [['i-fin-phone','020000001'],['r-ref','ORD-001']]){
  test(id+' alone triggers leave warning until cleared',()=>{
    assert.ok(html.includes('id="'+id+'"'));
    const input={value:''};
    const {dirty,leaveAsk}=require('node:vm').runInNewContext(guard+'\n({dirty,leaveAsk})',{
      $:name=>name===id?input:{value:''},CART:[],INV_DIRTY:true,INVS:[{}],ask:o=>o
    });
    assert.equal(dirty(),false);
    input.value=value;
    assert.equal(dirty(),true);
    assert.equal(leaveAsk().cancel,'อยู่ต่อ');
    assert.match(leaveAsk().html,/INV.*RT/);
    input.value='   ';
    assert.equal(dirty(),false);
  });
}
