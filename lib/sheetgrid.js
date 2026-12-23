// Google Sheets refuses a write below a tab's last row ("exceeds grid limits") and never adds rows by itself: a tab
// that fills up stops taking the app's writes (SyncLog, 23/12/2026). keepRoom() runs a write; when Sheets refuses it
// for that reason, it adds rows to the tab and runs the same write once more. Rows are only added at the end: no
// cell, format or formula that is already there changes.
const PAST_GRID = /exceeds grid limits/i;
const SPARE = 1000; // empty rows left below the last one written, so a growing tab is not extended on every write
const pastGrid = (e) => PAST_GRID.test(String(e && e.message));

// Add rows so the tab holds at least `lastRow` rows. false = the tab is long enough already (the refusal is about
// something else, such as a column) or is not there: nothing was added.
async function grow(api, tab, lastRow) {
  const r = await api(`?fields=${encodeURIComponent('sheets.properties(sheetId,title,gridProperties.rowCount)')}`);
  const p = ((r && r.sheets) || []).map((s) => s.properties || {}).find((x) => x.title === tab);
  const have = Number(p && p.gridProperties && p.gridProperties.rowCount);
  if (!have || have >= lastRow) return false;
  await api(':batchUpdate', { method: 'POST', body: { requests: [{ appendDimension: { sheetId: p.sheetId || 0, dimension: 'ROWS', length: lastRow - have + SPARE } }] } });
  return true;
}

// `write` must be safe to send twice: a write to fixed cells, never an append.
async function keepRoom(api, tab, lastRow, write) {
  try { return await write(); } catch (e) {
    // A failure while adding rows is not hidden: the caller marks the tab as out of step with the reason.
    if (!pastGrid(e) || !(await grow(api, tab, lastRow))) throw e;
    return write();
  }
}

module.exports = { keepRoom, pastGrid, SPARE };
