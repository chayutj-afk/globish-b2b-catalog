// Test only: faults of the deal type step (lib/dealtype.js after()) and a trace of what a request does, in order.
// The rest of the request runs normally. Installed by fakepeak.cjs; the faults are "step" in its state file:
//   slow: ms    the step's read of PeakHistory takes that long          hang: true   it never comes back
//   fail: true  that read fails                                         cap: ms      a shorter LIMIT than the real one
//   dbGone      the database is lost as the step starts and stays lost: every later call of the request fails too
// Trace lines: "save <table>", "log <event>", "chat", "after start", "after end". What the step itself writes is left out.
const { AsyncLocalStorage } = require('async_hooks');
const path = require('path');
module.exports = function install(fault, trace) {
  const root = path.resolve(__dirname, '../..'), hub = require(root + '/lib/hub'), dt = require(root + '/lib/dealtype');
  const step = new AsyncLocalStorage(), realCap = dt.LIMIT && dt.LIMIT.refresh, after = dt.after;
  let gone = false;
  for (const k of ['readTable', 'appendRows', 'updateRow', 'writeChecked', 'replaceTable', 'log']) {
    const real = hub[k];
    hub[k] = async (...a) => {
      const f = fault(), inside = step.getStore();
      if (!f.dbGone) gone = false; else if (inside) gone = true;
      if (gone) throw new Error('test: database gone');
      if (inside && k === 'readTable' && a[0] === 'PeakHistory') {
        if (f.slow) await new Promise((r) => setTimeout(r, f.slow));
        if (f.hang) await new Promise(() => {});
        if (f.fail) throw new Error('test: the deal type step fails');
      }
      const out = await real(...a);
      // A SyncLog line is a "log" however it is written: the history pull opens its line first and ends it with updateRow.
      const line = a[0] === 'SyncLog' && k !== 'log' ? [].concat(k === 'updateRow' ? a[2] : a[1])[0] : null;
      if (!inside && k !== 'readTable') trace(k === 'log' ? `log ${a[1]}` : line && line.event ? `log ${line.event}` : `save ${a[0]}`);
      return out;
    };
  }
  dt.after = async (...a) => {
    if (dt.LIMIT) dt.LIMIT.refresh = fault().cap || realCap;
    trace('after start');
    try { return await step.run(true, () => after(...a)); } finally { trace('after end'); }
  };
};
