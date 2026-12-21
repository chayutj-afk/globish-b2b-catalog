const test = require('node:test');
const assert = require('node:assert/strict');
const html = require('node:fs').readFileSync(require.resolve('../request.html'),'utf8');
const source = html.slice(html.indexOf('async function loadAll()'),html.indexOf('// ─── payment notice'));
for (const prefix of ['ivr-', 'rtr-']) {
  test('history refresh preserves only matching pending reasons: '+prefix, async () => {
    let fields = ['1','2','3'].map(id=>({id:prefix+id,value:'draft <'+id+'>'}));
    const root = {querySelectorAll:selector=>fields.filter(f=>selector.includes(prefix))};
    const noop = ()=>{};
    const ctx = {api:async()=>({requests:[]}),loadClasses:noop, fillWho:noop,fillQTPicker:noop,
      renderMine:noop, updateSum:noop,autoTab:noop,applyDeep:noop,rememberMine:noop,markHit:noop,
      $:id=>id==='tab-pend'?root:fields.find(f=>f.id===id),
      renderPending(){fields=['2','4','1'].map(id=>({id:prefix+id,value:''}))}};
    await require('node:vm').runInNewContext(source+'\nloadAll()',ctx);
    assert.deepEqual(fields.map(f=>f.value),['draft <2>','','draft <1>']);
  });
}
