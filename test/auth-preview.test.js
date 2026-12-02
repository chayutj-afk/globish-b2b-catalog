const test = require('node:test');
const assert = require('node:assert');
process.env.AUTH_SECRET = 'x'.repeat(40);
process.env.APP_URL = 'https://globish-sales-desk.vercel.app';
process.env.GOOGLE_CLIENT_ID = 'cid'; process.env.GOOGLE_CLIENT_SECRET = 'sec';
const s = require('../lib/core/session');
const PREV = 'https://globish-b2b-catalog-git-feature-google-b72c21-chay-s-projects2.vercel.app';
const fake = (host, query = {}, cookie = '') => {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(code, h) { this.code = code; Object.assign(this.headers, h); }, end() { this.ended = true; } };
  return [{ headers: { host, 'x-forwarded-proto': 'https', cookie }, query }, res];
};

test('only this project\'s Preview hosts are accepted', () => {
  assert.equal(s.previewOrigin(PREV), PREV);
  assert.equal(s.previewOrigin(PREV + '/'), PREV);
  assert.equal(s.previewOrigin('https://evil.vercel.app'), '');
  assert.equal(s.previewOrigin('https://globish-b2b-catalog-x-chay-s-projects2.vercel.app.evil.com'), '');
  assert.equal(s.previewOrigin('http://globish-b2b-catalog-x-chay-s-projects2.vercel.app'), '');
});

test('sign-in on a Preview goes to production with the way back', async () => {
  const [req, res] = fake(PREV.replace('https://', ''), { next: '/pr' });
  await require('../api/auth/google')(req, res);
  assert.equal(res.code, 302);
  assert.equal(res.headers.Location, `https://globish-sales-desk.vercel.app/api/auth/google?next=%2Fpr&return=${encodeURIComponent(PREV)}`);
});

test('production keeps the way back in the state only for a Preview host', async () => {
  let [req, res] = fake('globish-sales-desk.vercel.app', { next: '/pr', return: PREV });
  await require('../api/auth/google')(req, res);
  const st = new URL(res.headers.Location).searchParams.get('state').split('.');
  assert.equal(Buffer.from(st[2], 'base64url').toString(), PREV);
  [req, res] = fake('globish-sales-desk.vercel.app', { next: '/pr', return: 'https://evil.example' });
  await require('../api/auth/google')(req, res);
  assert.equal(new URL(res.headers.Location).searchParams.get('state').split('.').length, 2);
});

test('the handoff token signs in on that Preview only, and not for long', async () => {
  const cb = require('../api/auth/callback');
  const tok = s.handoffToken('Staff@globish.co.th', 'Staff', PREV);
  let [req, res] = fake(PREV.replace('https://', ''), { handoff: tok, next: '/pr' });
  await cb(req, res);
  assert.equal(res.headers.Location, '/pr');
  assert.ok(res.headers['Set-Cookie'].some((c) => c.startsWith('gc_session=') && !c.includes('Max-Age=0')));
  [req, res] = fake('globish-b2b-catalog-other-chay-s-projects2.vercel.app', { handoff: tok, next: '/pr' });
  await cb(req, res);
  assert.equal(res.headers.Location, '/signin.html?error=state');
  const session = decodeURIComponent(s.issue('staff@globish.co.th', 'Staff').header.split(';')[0].split('=')[1]);
  [req, res] = fake(PREV.replace('https://', ''), { handoff: session });
  await cb(req, res);
  assert.equal(res.headers.Location, '/signin.html?error=state', 'a session cookie is not a handoff token');
  const old = s.sign({ email: 'staff@globish.co.th', name: 'S', h: 'preview', aud: PREV, exp: Date.now() - 1 });
  [req, res] = fake(PREV.replace('https://', ''), { handoff: old });
  await cb(req, res);
  assert.equal(res.headers.Location, '/signin.html?error=state');
  [req, res] = fake(PREV.replace('https://', ''), { handoff: tok, next: '//evil.com' });
  await cb(req, res);
  assert.equal(res.headers.Location, '/');
});
