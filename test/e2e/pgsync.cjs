// e2e on Postgres (start-pg.sh): the API suite reads and edits the mock JSON file directly in many places.
// To run it unchanged, the dev server keeps that file and the database in step:
//   before each request: if the file changed since we last wrote it, load it into the database;
//   after each request: write the database back to the file (same layout as the mock store).
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '../..');
const hub = require(path.join(root, 'lib/core/hub.js'));
const db = require(path.join(root, 'lib/core/db.js'));

const RANGE_KEYS = { Components: 'Components!B2:D', SalesPerf: 'Lists!K2:L', Settings: 'Settings!A2:B60', Products: 'Products!A2:P' };
let lastWrite = 0;

async function loadFile(file) {
  const x = JSON.parse(fs.readFileSync(file, 'utf8'));
  await db.tx(async (c) => {
    for (const [t, cols] of Object.entries(hub.TABLES)) {
      await c.query('DELETE FROM hub_rows WHERE tab = $1', [t]);
      const rows = x[t] || [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i] || [];
        if (!r.some((v) => String(v ?? '') !== '')) continue;
        const d = {};
        cols.forEach((col, j) => { if (!col.startsWith('_') && r[j] !== undefined && r[j] !== null && r[j] !== '') d[col] = String(r[j]).replace(/^'/, ''); });
        await c.query('INSERT INTO hub_rows (tab, row, data) VALUES ($1, $2, $3::jsonb)', [t, i + 2, JSON.stringify(d)]);
      }
    }
    const put = (k, v) => c.query('INSERT INTO hub_ranges (range, vals) VALUES ($1, $2::jsonb) ON CONFLICT (range) DO UPDATE SET vals = EXCLUDED.vals', [k, JSON.stringify(v || [])]);
    for (const [k, range] of Object.entries(RANGE_KEYS)) if (x[k]) await put(range, x[k]);
    if (x.Lists && typeof x.Lists === 'object') for (const [range, v] of Object.entries(x.Lists)) await put(range, v);
  });
}

async function writeFile(file) {
  const x = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  for (const [t, cols] of Object.entries(hub.TABLES)) {
    const r = await db.query('SELECT row, data FROM hub_rows WHERE tab = $1 ORDER BY row', [t]);
    const out = [];
    for (const { row, data } of r.rows) {
      while (out.length < row - 2) out.push([]);
      const arr = cols.map((col) => (col.startsWith('_') ? '' : hub.cell((data || {})[col] ?? '', col)));
      while (arr.length && arr[arr.length - 1] === '') arr.pop();
      out[row - 2] = arr;
    }
    x[t] = out;
  }
  const s = await db.query('SELECT vals FROM hub_ranges WHERE range = $1', ['Settings!A2:B60']);
  if (s.rows.length) x.Settings = s.rows[0].vals;
  fs.writeFileSync(file, JSON.stringify(x, null, 1));
  lastWrite = fs.statSync(file).mtimeMs;
}

async function before(file) {
  if (!fs.existsSync(file)) return;
  const m = fs.statSync(file).mtimeMs;
  if (m !== lastWrite) await loadFile(file);
}
async function after(file) {
  await hub.pg().flush();
  await writeFile(file);
}

module.exports = { before, after, loadFile, writeFile };
